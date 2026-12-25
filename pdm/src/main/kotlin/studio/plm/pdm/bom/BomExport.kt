package studio.plm.pdm.bom

import org.springframework.http.ContentDisposition
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.part.PdmPartRevisionRepository
import studio.plm.pdm.shared.displayLabel

/** 내보내기에서 따라가는 BOM 레벨의 상한. 루트는 레벨 0이다. */
internal const val MAX_BOM_EXPORT_DEPTH = 100

data class BomExport(val fileName: String, val rows: List<BomExportRow>)

/** BOM 내보내기용 조회. 상세·트리 조회를 그대로 쓰며 상태·감사·scopeVersion을 바꾸지 않는다. */
@Service
class BomExportService(
    private val boms: BomService,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
) {
    /** 개정을 먼저 확정하고 같은 읽기 시점에서 그 개정의 트리를 만든다. 지정한 개정이 없으면 404다. */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun export(scopeId: String, bomId: String, revisionId: String?, actor: Actor): BomExport {
        val detail = boms.get(scopeId, bomId, revisionId, actor).item
        val tree = boms.tree(scopeId, bomId, detail.revision.revisionId, actor, MAX_BOM_EXPORT_DEPTH).item
        val rootAttributes = partRevisions.findById(detail.rootPartRevisionId).orElse(null)
        val rootRevision = revisions.find(detail.rootPartRevisionId)
        if (rootAttributes == null || rootRevision == null) throw PlmException.notFound("루트 품목 개정을 찾을 수 없습니다.")

        val rows = mutableListOf(
            BomExportRow(
                level = 0,
                parentPartNumber = "",
                position = null,
                partNumber = detail.rootPartNumber,
                name = detail.rootPartName,
                partRevision = rootRevision.displayLabel,
                quantity = "1",
                totalQuantity = "1",
                unit = rootAttributes.unit,
                note = "",
                hasChildBom = true,
            ),
        )
        // 트리는 전위 순서라 직전까지의 조상만 남기면 마지막 항목이 상위 품번이다.
        val ancestors = mutableListOf(detail.rootPartNumber)
        tree.nodes.forEach { node ->
            while (ancestors.size > node.depth) ancestors.removeAt(ancestors.lastIndex)
            val line = node.line
            rows += BomExportRow(
                level = node.depth,
                parentPartNumber = ancestors.last(),
                position = line.sortNo,
                partNumber = line.childPartNumber,
                name = line.childPartName,
                partRevision = "${line.childPartRevisionLabel}.${line.childPartIteration}",
                quantity = line.quantity,
                totalQuantity = node.totalQuantity,
                unit = line.unit,
                note = line.note.orEmpty(),
                hasChildBom = line.childBomRevisionId != null,
            )
            ancestors += line.childPartNumber
        }

        val revision = detail.revision
        val kind = if (detail.usage == BomUsage.MBOM) "MBOM" else "BOM"
        val fileName = "${detail.rootPartNumber}_${kind}_${revision.revisionLabel}.${revision.iteration}_${revision.state}.xlsx"
        return BomExport(fileName.replace(UNSAFE_FILE_CHARS, "_"), rows)
    }

    private companion object {
        val UNSAFE_FILE_CHARS = Regex("[^A-Za-z0-9._-]")
    }
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms/{bomId}/export")
class BomExportController(private val service: BomExportService) {
    @GetMapping
    fun export(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        @RequestParam(required = false) revisionId: String?,
        actor: Actor,
    ): ResponseEntity<ByteArray> {
        val export = service.export(scopeId, bomId, revisionId, actor)
        val bytes = BomXlsxWriter.write(export.rows)
        return ResponseEntity.ok()
            .contentType(MediaType.parseMediaType(BomXlsxWriter.MEDIA_TYPE))
            .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename(export.fileName).build().toString())
            .header("X-Content-Type-Options", "nosniff")
            .header(HttpHeaders.CACHE_CONTROL, "private, no-store")
            .body(bytes)
    }
}
