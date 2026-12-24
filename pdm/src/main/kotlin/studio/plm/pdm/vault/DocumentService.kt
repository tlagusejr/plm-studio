package studio.plm.pdm.vault

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.web.multipart.MultipartFile
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.FileNames
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.FileMetaInput
import studio.plm.core.revision.FileMetaView
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import studio.plm.pdm.api.DocumentCheckoutView
import studio.plm.pdm.api.DocumentCreate
import studio.plm.pdm.api.DocumentFileView
import studio.plm.pdm.api.DocumentPut
import studio.plm.pdm.api.DocumentVersionView
import studio.plm.pdm.api.DocumentView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmFileBody
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmNumbers
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRevisionCreate
import studio.plm.pdm.api.PdmRevisionView
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.shared.displayLabel
import java.io.IOException
import java.security.MessageDigest
import java.time.Clock
import java.util.HexFormat

/** [open]이 저장 파일을 한 번 열어 해시를 확인하고 그 파일을 그대로 돌려준다. */
class DocumentContent(val fileName: String, val open: () -> PdmFileBody)

/** 문서 마스터·배타 체크아웃·체크인 이력과 저장소 파일을 다룬다. 모든 쓰기는 범위 루트를 먼저 잠근다. */
@Service
class DocumentService(
    private val access: PdmAccess,
    private val documents: PdmDocumentRepository,
    private val checkouts: PdmDocumentCheckoutRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
    private val vault: PdmVaultStorage,
    private val clock: Clock,
) {
    private data class LockedDocument(val doc: PdmDocument, val latest: RevisionView)

    private class Upload(val fileName: String, val bytes: ByteArray, val mimeType: String?)

    @Transactional(readOnly = true)
    fun list(scopeId: String, q: String?, actor: Actor): PdmItemsResponse<DocumentView> {
        val scope = access.requireRead(scopeId, actor)
        val needle = q?.trim()?.lowercase()
        val found = documents.findAllByScopeIdOrderByNumberAsc(scopeId)
            .filter { needle.isNullOrEmpty() || it.number.lowercase().contains(needle) || it.title.lowercase().contains(needle) }
        if (found.isEmpty()) return PdmItemsResponse(scope.version, emptyList())
        val latest = revisions.findLatest(ModuleCodes.PDM, PdmRefs.DOCUMENT, found.map { it.id })
        val open = checkouts.findAllByDocumentIdIn(found.map { it.id }).associateBy { it.documentId }
        return PdmItemsResponse(
            scope.version,
            found.map { doc ->
                val revision = checkNotNull(latest[doc.id]) { "문서 개정이 없습니다: ${doc.id}" }
                documentView(doc, revision, revision, open[doc.id])
            },
        )
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, documentId: String, revisionId: String?, actor: Actor): PdmItemResponse<DocumentView> {
        val scope = access.requireRead(scopeId, actor)
        val doc = findDocument(scopeId, documentId)
        val latest = latestRevision(doc)
        val revision = if (revisionId == null) latest else pinnedRevision(doc, revisionId)
        return PdmItemResponse(scope.version, documentView(doc, revision, latest, checkouts.findByDocumentId(doc.id)))
    }

    @Transactional
    fun create(scopeId: String, actor: Actor, expected: Long, input: DocumentCreate): PdmWriteResponse<DocumentView> {
        access.lockForWrite(scopeId, actor, expected) { it.requireEditor() }
        vault.requireEnabled()
        val number = PdmNumbers.normalize(input.number, "number")
        val title = requireTitle(input.title)
        if (documents.existsByScopeIdAndNumber(scopeId, number)) throw PlmException.duplicate("이미 사용 중인 문서 번호입니다.")
        val doc = documents.saveAndFlush(PdmDocument(scopeId, number, title, actor.userId))
        revisions.create(CreateRevisionCommand(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), PdmRefs.scope(scopeId), null, null, actor))
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), "PDM_DOCUMENT_CREATED", afterState = number)
        return finish(scopeId, doc)
    }

    @Transactional
    fun put(scopeId: String, documentId: String, actor: Actor, expected: Long, input: DocumentPut): PdmWriteResponse<DocumentView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val doc = findDocument(scopeId, documentId)
            locked.requireDraftOwner(doc.ownerId, actor)
        }
        val (doc, latest) = lockForChange(scopeId, documentId)
        if (latest.lifecycleState != LifecycleState.IN_WORK) throw PlmException.invalidTransition("작성 중인 최신 개정만 편집할 수 있습니다.")
        val title = requireTitle(input.title)
        val before = doc.title
        doc.title = title
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), "PDM_DOCUMENT_PUT", before, title)
        return finish(scopeId, doc)
    }

    @Transactional
    fun checkout(scopeId: String, documentId: String, actor: Actor, expected: Long): PdmWriteResponse<DocumentView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            findDocument(scopeId, documentId)
            locked.requireEditor()
        }
        val (doc, latest) = lockForChange(scopeId, documentId)
        if (latest.lifecycleState != LifecycleState.IN_WORK) throw PlmException.invalidTransition("작성 중인 최신 개정만 체크아웃할 수 있습니다.")
        if (checkouts.existsByDocumentId(doc.id)) throw PlmException(ErrorCode.CHECKOUT_CONFLICT, "이미 체크아웃된 문서입니다.")
        checkouts.saveAndFlush(PdmDocumentCheckout(doc.id, actor.userId, clock.nowUtc(), latest.id))
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), "PDM_DOCUMENT_CHECKED_OUT", afterState = latest.id)
        return finish(scopeId, doc)
    }

    @Transactional
    fun cancelCheckout(scopeId: String, documentId: String, actor: Actor, expected: Long): PdmWriteResponse<DocumentView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val doc = findDocument(scopeId, documentId)
            locked.requireEditor()
            requireNotHeldByOther(doc, actor, "체크아웃한 본인만 취소할 수 있습니다.")
        }
        val (doc) = lockForChange(scopeId, documentId)
        val checkout = requireCheckout(doc)
        checkouts.delete(checkout)
        checkouts.flush()
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), "PDM_DOCUMENT_CHECKOUT_CANCELLED", beforeState = checkout.userId)
        return finish(scopeId, doc)
    }

    @Transactional
    fun checkin(
        scopeId: String,
        documentId: String,
        actor: Actor,
        expected: Long,
        file: MultipartFile,
        note: String?,
    ): PdmWriteResponse<DocumentView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val doc = findDocument(scopeId, documentId)
            locked.requireEditor()
            requireNotHeldByOther(doc, actor, "체크아웃한 본인만 체크인할 수 있습니다.")
        }
        val (doc, latest) = lockForChange(scopeId, documentId)
        val checkout = requireCheckout(doc)
        if (checkout.baseRevisionId != latest.id || latest.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("체크아웃 기준의 작성 중 개정만 체크인할 수 있습니다.")
        }
        val normalizedNote = normalizeNote(note)
        val upload = readUpload(file)
        val storageKey = vault.store(upload.bytes)
        deleteOnRollback(storageKey)
        try {
            val meta = FileMetaInput(upload.fileName, upload.bytes.size.toLong(), sha256(upload.bytes), upload.mimeType, storageKey)
            val scope = PdmRefs.scope(scopeId)
            val target = if (latest.file == null) {
                revisions.attachFile(latest.id, scope, meta, actor)
            } else {
                revisions.create(
                    CreateRevisionCommand(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), scope, normalizedNote, meta, actor, RevisionChange.NEW_ITERATION),
                )
            }
            checkouts.delete(checkout)
            checkouts.flush()
            audit.record(
                actor.userId, scope, PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), "PDM_DOCUMENT_CHECKED_IN",
                beforeState = latest.displayLabel, afterState = target.displayLabel,
            )
            return finish(scopeId, doc)
        } catch (error: Throwable) {
            vault.delete(storageKey)
            throw error
        }
    }

    @Transactional(readOnly = true)
    fun revisions(scopeId: String, documentId: String, actor: Actor): PdmItemsResponse<DocumentVersionView> {
        val scope = access.requireRead(scopeId, actor)
        val doc = findDocument(scopeId, documentId)
        val items = revisions.history(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id)).map { revision ->
            DocumentVersionView(PdmRevisionView.of(revision), revision.file?.let(::fileView))
        }
        return PdmItemsResponse(scope.version, items)
    }

    @Transactional
    fun createRevision(
        scopeId: String,
        documentId: String,
        actor: Actor,
        expected: Long,
        input: PdmRevisionCreate,
    ): PdmWriteResponse<DocumentView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val doc = findDocument(scopeId, documentId)
            locked.requireDraftOwner(doc.ownerId, actor)
        }
        val (doc, latest) = lockForChange(scopeId, documentId)
        if (input.change != RevisionChange.NEW_REVISION) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "change", "새 개정은 NEW_REVISION으로만 만들 수 있습니다.")
        }
        val normalizedNote = normalizeNote(input.note)
        if (latest.lifecycleState != LifecycleState.RELEASED) throw PlmException.invalidTransition("발행된 최신 개정에서만 새 개정을 만들 수 있습니다.")
        if (checkouts.existsByDocumentId(doc.id)) throw PlmException.invalidTransition("체크아웃을 먼저 정리해야 새 개정을 만들 수 있습니다.")
        val created = revisions.create(
            CreateRevisionCommand(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), PdmRefs.scope(scopeId), normalizedNote, null, actor, RevisionChange.NEW_REVISION),
        )
        audit.record(
            actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), "PDM_DOCUMENT_REVISION_CREATED",
            beforeState = latest.displayLabel, afterState = created.displayLabel,
        )
        return finish(scopeId, doc)
    }

    @Transactional(readOnly = true)
    fun download(scopeId: String, documentId: String, revisionId: String, actor: Actor): DocumentContent {
        access.requireRead(scopeId, actor)
        val doc = findDocument(scopeId, documentId)
        val revision = pinnedRevision(doc, revisionId)
        vault.requireEnabled()
        val meta = revision.file ?: throw PlmException.notFound("파일이 없는 개정입니다.")
        val key = meta.storageKey ?: throw PlmException.notFound("파일이 없는 개정입니다.")
        return DocumentContent(meta.fileName) { vault.openVerified(key) { it.requireRecorded(meta) } }
    }

    private fun findDocument(scopeId: String, documentId: String): PdmDocument =
        EntityIds.findCanonical(documentId) { documents.findByIdAndScopeId(it, scopeId) }
            ?: throw PlmException.notFound("문서를 찾을 수 없습니다.")

    /** 저장소 사용 여부를 확인한 뒤 문서 마스터 → 최신 개정 순으로 잠근다. 범위 루트를 잠근 뒤에만 부른다. */
    private fun lockForChange(scopeId: String, documentId: String): LockedDocument {
        vault.requireEnabled()
        val doc = documents.findByIdAndScopeIdForUpdate(documentId, scopeId) ?: throw PlmException.notFound("문서를 찾을 수 없습니다.")
        val latest = latestRevision(doc)
        revisions.lockAll(listOf(latest.id))
        return LockedDocument(doc, latest)
    }

    private fun finish(scopeId: String, doc: PdmDocument): PdmWriteResponse<DocumentView> =
        PdmWriteResponse(scopeId, access.finishWrite(scopeId), currentView(doc))

    /** 버전 확인보다 먼저 보는 행위 권한. 체크아웃이 없는 상태는 잠근 뒤 [requireCheckout]이 전이 오류로 판정한다. */
    private fun requireNotHeldByOther(doc: PdmDocument, actor: Actor, message: String) {
        val checkout = checkouts.findByDocumentId(doc.id)
        if (checkout != null && checkout.userId != actor.userId) throw PlmException.forbidden(message)
    }

    private fun requireCheckout(doc: PdmDocument): PdmDocumentCheckout =
        checkouts.findByDocumentId(doc.id) ?: throw PlmException.invalidTransition("체크아웃 상태가 아닙니다.")

    private fun latestRevision(doc: PdmDocument): RevisionView =
        revisions.findLatest(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id)) ?: throw PlmException.notFound("문서 개정을 찾을 수 없습니다.")

    private fun pinnedRevision(doc: PdmDocument, revisionId: String): RevisionView =
        EntityIds.findCanonical(revisionId) { revisions.find(it) }
            ?.takeIf { it.ownerRef.withoutRevision() == PdmRefs.ref(PdmRefs.DOCUMENT, doc.id) }
            ?: throw PlmException.notFound("문서 개정을 찾을 수 없습니다.")

    private fun currentView(doc: PdmDocument): DocumentView {
        val latest = latestRevision(doc)
        return documentView(doc, latest, latest, checkouts.findByDocumentId(doc.id))
    }

    private fun documentView(doc: PdmDocument, revision: RevisionView, latest: RevisionView, checkout: PdmDocumentCheckout?): DocumentView =
        DocumentView(
            id = doc.id,
            number = doc.number,
            title = doc.title,
            ownerId = doc.ownerId,
            revision = PdmRevisionView.of(revision),
            latestRevisionId = latest.id,
            file = revision.file?.let(::fileView),
            checkout = checkout?.let { DocumentCheckoutView(it.userId, it.checkedOutAt, it.baseRevisionId) },
        )

    private fun fileView(file: FileMetaView): DocumentFileView =
        DocumentFileView(file.fileName, file.sizeBytes, file.sha256, file.mimeType)

    private fun requireTitle(raw: String): String {
        val value = raw.trim()
        if (value.isEmpty()) throw PlmException.invalidInput(ViolationCode.REQUIRED, "title", "제목을 입력하세요.")
        if (value.length > MAX_TITLE_LENGTH) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "title", "제목은 ${MAX_TITLE_LENGTH}자 이하입니다.")
        return value
    }

    private fun normalizeNote(raw: String?): String? {
        val value = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        if (value.length > MAX_NOTE_LENGTH) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "note", "사유는 ${MAX_NOTE_LENGTH}자 이하입니다.")
        return value
    }

    /** 파일명 → 신고된 크기 → 실제 크기 → MIME 순으로 확인한다. 신고된 크기가 넘으면 본문을 읽지 않는다. */
    private fun readUpload(file: MultipartFile): Upload {
        val fileName = requireFileName(file.originalFilename)
        requireWithinLimit(file.size)
        val bytes = readBytes(file)
        requireWithinLimit(bytes.size.toLong())
        val mimeType = file.contentType?.trim()?.takeIf { it.isNotEmpty() }
        if ((mimeType?.length ?: 0) > MAX_MIME_LENGTH) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "mimeType", "MIME 형식은 ${MAX_MIME_LENGTH}자 이하입니다.")
        }
        return Upload(fileName, bytes, mimeType)
    }

    private fun requireWithinLimit(size: Long) {
        if (size > vault.maxBytes) {
            throw PlmException.invalidInput(ViolationCode.FILE_TOO_LARGE, "file", "파일은 ${vault.maxBytes}바이트까지 저장할 수 있습니다.")
        }
    }

    private fun requireFileName(raw: String?): String {
        val name = raw?.trim().orEmpty()
        if (!FileNames.isValid(name)) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "fileName", "파일명은 경로 없는 1~255자 이름이어야 합니다.")
        }
        return name
    }

    private fun readBytes(file: MultipartFile): ByteArray =
        try {
            file.bytes
        } catch (_: IOException) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "file", "파일을 읽을 수 없습니다.")
        }

    private fun sha256(bytes: ByteArray): String =
        HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun deleteOnRollback(storageKey: String) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) return
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                override fun afterCompletion(status: Int) {
                    if (status != TransactionSynchronization.STATUS_COMMITTED) vault.delete(storageKey)
                }
            },
        )
    }

    private companion object {
        const val MAX_TITLE_LENGTH = 255
        const val MAX_NOTE_LENGTH = 1000
        const val MAX_MIME_LENGTH = 128
    }
}
