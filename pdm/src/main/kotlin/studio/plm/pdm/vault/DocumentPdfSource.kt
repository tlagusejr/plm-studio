package studio.plm.pdm.vault

import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.pdm.api.DocumentFileView
import studio.plm.pdm.api.PdmDocumentFile
import studio.plm.pdm.api.PdmPdfContent
import studio.plm.pdm.api.PdmPdfSource
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRevisionView
import java.util.Locale

/** 품목 첨부가 쓰는 문서 조회·PDF 읽기. 문서·개정·파일을 바꾸지 않는다. */
@Component
class DocumentPdfSource(
    private val documents: PdmDocumentRepository,
    private val revisions: RevisionService,
    private val vault: PdmVaultStorage,
) : PdmPdfSource {
    @Transactional(readOnly = true)
    override fun findAll(scopeId: String, documentRevisionIds: Set<String>): Map<String, PdmDocumentFile> =
        lookup(scopeId, documentRevisionIds).mapValues { it.value.first }

    override fun requireAvailable() = vault.requireEnabled()

    @Transactional(readOnly = true)
    override fun readPdf(scopeId: String, documentId: String, documentRevisionId: String): PdmPdfContent {
        vault.requireEnabled()
        val (source, revision) = lookup(scopeId, setOf(documentRevisionId))[documentRevisionId]
            ?.takeIf { it.first.documentId == documentId }
            ?: throw PlmException.notFound("문서 개정의 파일을 찾을 수 없습니다.")
        val meta = checkNotNull(revision.file)
        requirePdfMeta(source.file)
        val key = meta.storageKey ?: throw PlmException.notFound("파일이 없는 개정입니다.")
        return PdmPdfContent(source) {
            vault.openVerified(key) { stored ->
                requireWithinLimit(stored.size)
                if (!stored.head(MAGIC.size).contentEquals(MAGIC)) throw invalidFormat("PDF 파일이 아닙니다.")
                stored.requireRecorded(meta)
            }
        }
    }

    private fun lookup(scopeId: String, revisionIds: Set<String>): Map<String, Pair<PdmDocumentFile, RevisionView>> {
        val found = revisions.findAll(revisionIds.filter(EntityIds::isCanonical)).values.filter {
            it.ownerRef.module == ModuleCodes.PDM && it.ownerRef.entityType == PdmRefs.DOCUMENT && it.file != null
        }
        if (found.isEmpty()) return emptyMap()
        val byId = documents.findAllById(found.map { it.ownerRef.entityId }.distinct()).filter { it.scopeId == scopeId }.associateBy { it.id }
        return found.mapNotNull { revision ->
            val doc = byId[revision.ownerRef.entityId] ?: return@mapNotNull null
            val meta = revision.file!!
            val source = PdmDocumentFile(
                documentId = doc.id,
                documentNumber = doc.number,
                documentTitle = doc.title,
                revision = PdmRevisionView.of(revision),
                fileId = meta.id,
                file = DocumentFileView(meta.fileName, meta.sizeBytes, meta.sha256, meta.mimeType),
            )
            revision.id to (source to revision)
        }.toMap()
    }

    /** 본문을 읽기 전에 확인할 수 있는 조건: 확장자, 신고된 MIME, 기록한 크기. */
    private fun requirePdfMeta(file: DocumentFileView) {
        if (!file.fileName.lowercase(Locale.ROOT).endsWith(".pdf")) throw invalidFormat("파일명이 .pdf로 끝나야 합니다.")
        // `; charset=binary` 같은 파라미터는 빼고 형식만 비교한다.
        val mime = file.mimeType?.trim().orEmpty()
        if (mime.isNotEmpty() && mime.substringBefore(';').trim().lowercase(Locale.ROOT) !in MIME_TYPES) throw invalidFormat("PDF로 볼 수 없는 MIME 형식입니다.")
        requireWithinLimit(file.sizeBytes)
    }

    private fun requireWithinLimit(size: Long) {
        if (size > vault.maxBytes) {
            throw PlmException.invalidInput(ViolationCode.FILE_TOO_LARGE, FIELD, "파일은 ${vault.maxBytes}바이트까지 첨부할 수 있습니다.")
        }
    }

    private fun invalidFormat(message: String) = PlmException.invalidInput(ViolationCode.INVALID_FORMAT, FIELD, message)

    private companion object {
        const val FIELD = "documentRevisionId"
        val MAGIC = "%PDF-".toByteArray(Charsets.US_ASCII)
        val MIME_TYPES = setOf("application/pdf", "application/octet-stream")
    }
}
