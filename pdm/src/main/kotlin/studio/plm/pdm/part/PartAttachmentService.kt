package studio.plm.pdm.part

import org.springframework.core.io.InputStreamResource
import org.springframework.http.ContentDisposition
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.DeleteMapping
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionView
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PartAttachmentFormat
import studio.plm.pdm.api.PartAttachmentLink
import studio.plm.pdm.api.PartAttachmentView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmDeletedResult
import studio.plm.pdm.api.PdmDocumentFile
import studio.plm.pdm.api.PdmFileBody
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmPdfSource
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.requireDraftOwner

/** [open]이 저장 파일을 한 번 열어 확인하고 그 파일을 그대로 돌려준다. */
class PartAttachmentContent(val fileName: String, val contentType: MediaType, val inline: Boolean, val open: () -> PdmFileBody)

/**
 * 품목 개정의 PDF·STEP 첨부. 읽기는 범위 읽기 권한, 쓰기는 품목 초안 소유자의 최신 IN_WORK 개정이다.
 *
 * 문서는 [PdmPdfSource]로만 읽는다. 문서의 발행 여부는 표시만 하며 품목 발행 조건에 넣지 않는다.
 */
@Service
class PartAttachmentService(
    private val access: PdmAccess,
    private val parts: PartService,
    private val attachments: PdmPartAttachmentRepository,
    private val files: PdmPdfSource,
    private val audit: AuditLogService,
) {
    @Transactional(readOnly = true)
    fun list(scopeId: String, partId: String, revisionId: String, actor: Actor): PdmItemsResponse<PartAttachmentView> {
        val scope = access.requireRead(scopeId, actor)
        val part = parts.requirePart(scopeId, partId)
        val revision = parts.requireRevision(part, revisionId)
        val rows = attachments.findAllByPartRevisionId(revision.id)
        val sources = files.findAll(scopeId, rows.mapTo(mutableSetOf()) { it.documentRevisionId })
        val items = rows.map { row ->
            view(row, checkNotNull(sources[row.documentRevisionId]) { "첨부한 문서 개정이 없습니다: ${row.id}" })
        }.sortedBy { it.documentNumber }
        return PdmItemsResponse(scope.version, items)
    }

    @Transactional
    fun link(
        scopeId: String,
        partId: String,
        revisionId: String,
        actor: Actor,
        expected: Long,
        input: PartAttachmentLink,
    ): PdmWriteResponse<PartAttachmentView> {
        lateinit var part: PdmPart
        access.lockForWrite(scopeId, actor, expected) { locked ->
            part = parts.requirePart(scopeId, partId)
            parts.requireRevision(part, revisionId)
            files.findAll(scopeId, setOf(input.documentRevisionId))[input.documentRevisionId]
                ?.takeIf { it.documentId == input.documentId }
                ?: throw PlmException.notFound("문서 개정의 파일을 찾을 수 없습니다.")
            locked.requireDraftOwner(part.ownerId, actor)
        }
        files.requireAvailable()
        val latest = parts.lockLatest(part)
        requireWritable(latest, revisionId)
        if (attachments.existsByPartRevisionIdAndDocumentId(latest.id, input.documentId)) {
            throw PlmException.duplicate("이미 첨부한 문서입니다. 다른 개정을 붙이려면 먼저 해제하세요.")
        }
        val file = files.read(scopeId, input.documentId, input.documentRevisionId)
        // 연결할 때는 확인만 하고 본문은 쓰지 않는다.
        file.open().stream.close()
        val source = file.source
        val row = attachments.saveAndFlush(
            PdmPartAttachment(
                partRevisionId = latest.id,
                documentId = source.documentId,
                documentRevisionId = source.revision.revisionId,
                fileId = source.fileId,
                sha256 = source.file.sha256,
                linkedBy = actor.userId,
            ),
        )
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            PdmRefs.ref(PdmRefs.PART, part.id, latest.id),
            "PART_ATTACHMENT_LINKED",
            afterState = describe(row, source),
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), view(row, source))
    }

    @Transactional
    fun unlink(
        scopeId: String,
        partId: String,
        revisionId: String,
        attachmentId: String,
        actor: Actor,
        expected: Long,
    ): PdmWriteResponse<PdmDeletedResult> {
        lateinit var part: PdmPart
        lateinit var row: PdmPartAttachment
        access.lockForWrite(scopeId, actor, expected) { locked ->
            part = parts.requirePart(scopeId, partId)
            row = requireAttachment(parts.requireRevision(part, revisionId), attachmentId)
            locked.requireDraftOwner(part.ownerId, actor)
        }
        val latest = parts.lockLatest(part)
        requireWritable(latest, revisionId)
        val source = files.findAll(scopeId, setOf(row.documentRevisionId))[row.documentRevisionId]
        attachments.delete(row)
        attachments.flush()
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            PdmRefs.ref(PdmRefs.PART, part.id, latest.id),
            "PART_ATTACHMENT_UNLINKED",
            beforeState = describe(row, source),
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), PdmDeletedResult(row.id))
    }

    /**
     * [disposition] 형식은 읽기 권한과 소속을 확인한 뒤에 본다(404 → 403 → 400).
     *
     * STEP은 `inline`을 요청해도 내려받기로 보내고 형식도 일반 바이트로 알려 브라우저가 열지 않게 한다.
     */
    @Transactional(readOnly = true)
    fun content(
        scopeId: String,
        partId: String,
        revisionId: String,
        attachmentId: String,
        actor: Actor,
        disposition: String? = null,
    ): PartAttachmentContent {
        access.requireRead(scopeId, actor)
        val part = parts.requirePart(scopeId, partId)
        val row = requireAttachment(parts.requireRevision(part, revisionId), attachmentId)
        files.requireAvailable()
        val inline = when (disposition) {
            null, "attachment" -> false
            "inline" -> true
            else -> throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "disposition", "inline 또는 attachment만 받습니다.")
        }
        val file = files.read(scopeId, row.documentId, row.documentRevisionId)
        check(file.source.fileId == row.fileId && file.source.file.sha256 == row.sha256) { "첨부가 고정한 파일과 다릅니다: ${row.id}" }
        val name = file.source.file.fileName
        return when (file.format) {
            PartAttachmentFormat.PDF -> PartAttachmentContent(name, MediaType.APPLICATION_PDF, inline, file.open)
            PartAttachmentFormat.STEP -> PartAttachmentContent(name, MediaType.APPLICATION_OCTET_STREAM, inline = false, file.open)
        }
    }

    private fun requireAttachment(revision: RevisionView, attachmentId: String): PdmPartAttachment =
        EntityIds.findCanonical(attachmentId) { attachments.findByIdAndPartRevisionId(it, revision.id) }
            ?: throw PlmException.notFound("첨부를 찾을 수 없습니다.")

    private fun requireWritable(latest: RevisionView, revisionId: String) {
        if (latest.id != revisionId || latest.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("최신 작성 중 개정의 첨부만 바꿀 수 있습니다.")
        }
    }

    private fun describe(row: PdmPartAttachment, source: PdmDocumentFile?): String {
        val pinned = source?.let { "${it.documentNumber} ${it.revision.revisionLabel}.${it.revision.iteration}" } ?: row.documentRevisionId
        return "$pinned sha256=${row.sha256}"
    }

    private fun view(row: PdmPartAttachment, source: PdmDocumentFile) = PartAttachmentView(
        id = row.id,
        partRevisionId = row.partRevisionId,
        documentId = row.documentId,
        documentNumber = source.documentNumber,
        documentTitle = source.documentTitle,
        documentRevision = source.revision,
        file = source.file,
        linkedBy = row.linkedBy,
        linkedAt = row.createdAt,
    )
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/parts/{partId}/revisions/{revisionId}/attachments")
class PartAttachmentController(private val service: PartAttachmentService) {
    @GetMapping
    fun list(@PathVariable scopeId: String, @PathVariable partId: String, @PathVariable revisionId: String, actor: Actor) =
        service.list(scopeId, partId, revisionId, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun link(
        @PathVariable scopeId: String,
        @PathVariable partId: String,
        @PathVariable revisionId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: PartAttachmentLink,
    ) = service.link(scopeId, partId, revisionId, actor, expected.value, input)

    @DeleteMapping("/{attachmentId}")
    fun unlink(
        @PathVariable scopeId: String,
        @PathVariable partId: String,
        @PathVariable revisionId: String,
        @PathVariable attachmentId: String,
        actor: Actor,
        expected: ExpectedVersion,
    ) = service.unlink(scopeId, partId, revisionId, attachmentId, actor, expected.value)

    @GetMapping("/{attachmentId}/content")
    fun content(
        @PathVariable scopeId: String,
        @PathVariable partId: String,
        @PathVariable revisionId: String,
        @PathVariable attachmentId: String,
        @RequestParam(required = false) disposition: String?,
        actor: Actor,
    ): ResponseEntity<InputStreamResource> {
        val content = service.content(scopeId, partId, revisionId, attachmentId, actor, disposition)
        val body = content.open()
        val builder = if (content.inline) ContentDisposition.inline() else ContentDisposition.attachment()
        return ResponseEntity.ok()
            .header(HttpHeaders.CONTENT_DISPOSITION, builder.filename(content.fileName, Charsets.UTF_8).build().toString())
            .header("X-Content-Type-Options", "nosniff")
            .header(HttpHeaders.CACHE_CONTROL, "private, no-store")
            .contentType(content.contentType)
            .contentLength(body.size)
            .body(InputStreamResource(body.stream))
    }
}
