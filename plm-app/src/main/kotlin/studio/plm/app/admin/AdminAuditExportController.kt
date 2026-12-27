package studio.plm.app.admin

import org.springframework.http.CacheControl
import org.springframework.http.ContentDisposition
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditSearchFilter
import studio.plm.core.audit.AuditSearchItem
import studio.plm.core.audit.AuditSearchResult
import studio.plm.core.audit.AuditSearchService
import studio.plm.core.user.Actor

/** ADMIN의 감사 검색과 CSV. 권한과 조건은 [AuditSearchService]가 확인한다. */
@RestController
@RequestMapping("/api/v1/admin/audit")
class AdminAuditExportController(private val audit: AuditSearchService) {

    // 값을 문자열로 받는다. 형식 변환 오류가 관리자 확인보다 먼저 나가지 않고, 여러 번 온 값도 첫 값만 쓰이지 않는다.
    @GetMapping("/search")
    fun search(
        actor: Actor,
        @RequestParam(required = false) actorId: String?,
        @RequestParam(required = false) module: String?,
        @RequestParam(required = false) action: String?,
        @RequestParam(required = false) traceId: String?,
        @RequestParam(required = false) from: String?,
        @RequestParam(required = false) to: String?,
        @RequestParam(required = false) limit: String?,
    ): AuditSearchResult = audit.search(actor, AuditSearchFilter(actorId, module, action, traceId, from, to, limit))

    @GetMapping("/export.csv")
    fun export(
        actor: Actor,
        @RequestParam(required = false) actorId: String?,
        @RequestParam(required = false) module: String?,
        @RequestParam(required = false) action: String?,
        @RequestParam(required = false) traceId: String?,
        @RequestParam(required = false) from: String?,
        @RequestParam(required = false) to: String?,
        @RequestParam(required = false) limit: String?,
    ): ResponseEntity<ByteArray> {
        val result = audit.search(actor, AuditSearchFilter(actorId, module, action, traceId, from, to, limit))
        return ResponseEntity.ok()
            .contentType(MediaType("text", "csv", Charsets.UTF_8))
            .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename("audit-search.csv").build().toString())
            .header("X-Content-Type-Options", "nosniff")
            .cacheControl(CacheControl.noStore())
            .body(AuditCsv.write(result.items))
    }
}

/** RFC 4180 CSV. 스프레드시트가 수식으로 읽을 수 있는 셀은 앞에 '를 붙여 글자로 만든다. */
internal object AuditCsv {
    private const val BOM = "\uFEFF"
    private const val CRLF = "\r\n"

    /** 탭·CR로 시작하거나, 앞의 공백·제어문자·보이지 않는 문자를 지우면 수식 문자로 시작하는 값. */
    private val FORMULA = Regex("^(?:[\\t\\r]|[\\s\\p{Z}\\p{C}]*[=+\\-@＝＋－＠])")
    private val QUOTED = Regex("[\",\\r\\n]")

    private val COLUMNS: List<Pair<String, (AuditSearchItem) -> String?>> = listOf(
        "occurredAt" to { it.occurredAt.toString() },
        "actorId" to { it.actorId },
        "action" to { it.action },
        "scopeModule" to { it.scopeModule },
        "scopeId" to { it.scopeId },
        "subjectModule" to { it.subjectRef.module },
        "subjectType" to { it.subjectRef.entityType },
        "subjectId" to { it.subjectRef.entityId },
        "subjectRevisionId" to { it.subjectRef.revisionId },
        "beforeState" to { it.beforeState },
        "afterState" to { it.afterState },
        "traceId" to { it.traceId },
        "id" to { it.id },
    )

    fun write(items: List<AuditSearchItem>): ByteArray = buildString {
        append(BOM)
        append(COLUMNS.joinToString(",") { it.first }).append(CRLF)
        items.forEach { item -> append(COLUMNS.joinToString(",") { (_, value) -> cell(value(item).orEmpty()) }).append(CRLF) }
    }.toByteArray()

    fun cell(value: String): String {
        val safe = if (FORMULA.containsMatchIn(value)) "'$value" else value
        return if (QUOTED.containsMatchIn(safe)) "\"${safe.replace("\"", "\"\"")}\"" else safe
    }
}
