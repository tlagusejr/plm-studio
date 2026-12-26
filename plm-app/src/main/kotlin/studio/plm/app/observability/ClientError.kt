package studio.plm.app.observability

import com.fasterxml.jackson.annotation.JsonInclude
import com.fasterxml.jackson.core.JsonParser
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.SerializationFeature
import java.time.Instant

enum class ClientErrorKind(val summary: String) {
    JS("SCRIPT_FAILED"),
    PROMISE("UNHANDLED_REJECTION"),
    REACT("RENDER_FAILED"),
    CHUNK("CHUNK_FAILED"),
    RESOURCE("RESOURCE_FAILED"),
    API_5XX("SERVER_FAILED"),
    NETWORK("CONNECTION_FAILED"),
}

enum class ClientScreen {
    DASHBOARD, PROJECTS, OVERVIEW, GATES, WBS, DELIVERABLES, TICKETS, APPROVALS,
    PARTS, BOM, DOCUMENTS, ECR, ECO, ECN, USERS, AUDIT, MONITORING, CACHE, CODES, SETTINGS, OTHER,
}

enum class ClientErrorName { Error, TypeError, ReferenceError, RangeError, SyntaxError, URIError, EvalError }

enum class ClientBundle { MAIN, BOM }

private val assetVersionPattern = Regex("dev|[0-9a-f]{12}")
private val uuidPattern = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

@JsonInclude(JsonInclude.Include.NON_NULL)
data class ClientErrorReport(
    val kind: ClientErrorKind,
    val screen: ClientScreen,
    val version: String,
    val name: ClientErrorName,
    val bundle: ClientBundle? = null,
    val line: Int? = null,
    val column: Int? = null,
    val originalTraceId: String? = null,
) {
    init {
        require(assetVersionPattern.matches(version))
        require(line == null || (bundle != null && line in 1..10_000_000))
        require(column == null || (line != null && column in 1..10_000_000))
        require(originalTraceId == null || (kind == ClientErrorKind.API_5XX && uuidPattern.matches(originalTraceId)))
    }
}

data class ClientErrorEvent(
    val receivedAt: Instant,
    val receiptTraceId: String,
    val userId: String,
    val report: ClientErrorReport,
    val summary: String = report.kind.summary,
) {
    init {
        require(uuidPattern.matches(receiptTraceId) && uuidPattern.matches(userId))
        require(summary == report.kind.summary)
    }
}

/** 변환 전후의 필드와 JSON 타입까지 일치해야 한다. 디스크 복원에도 같은 규칙을 쓴다. */
internal class ClientErrorCodec(mapper: ObjectMapper) {
    private val json = mapper.copy()
        .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
        .disable(SerializationFeature.INDENT_OUTPUT, SerializationFeature.WRITE_DATES_AS_TIMESTAMPS)

    fun encode(event: ClientErrorEvent): ByteArray = (json.writeValueAsString(event) + "\n").toByteArray()

    fun <T> decode(bytes: ByteArray, type: Class<T>): T? = try {
        val text = bytes.decodeToString(throwOnInvalidSequence = true).removePrefix("\uFEFF")
        val tree = json.readTree(text)
        json.treeToValue(tree, type)?.takeIf { json.valueToTree<JsonNode>(it) == tree }
    } catch (_: Exception) {
        null
    }
}
