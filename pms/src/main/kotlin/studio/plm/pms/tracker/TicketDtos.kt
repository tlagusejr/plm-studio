package studio.plm.pms.tracker

import com.fasterxml.jackson.databind.JsonNode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import java.time.LocalDate
import java.time.format.DateTimeParseException

/** GET/POST/PATCH 티켓 응답. docs/openapi.yaml의 Ticket과 필드가 같다. */
data class TicketResponse(
    val id: String,
    val kind: TicketKind,
    val gateId: String?,
    val title: String,
    val description: String?,
    val ownerId: String,
    val severity: TicketSeverity,
    val blocking: Boolean,
    val dueDate: LocalDate?,
    val probability: Int?,
    val impact: Int?,
    val score: Int?,
    val status: TicketStatus,
)

fun Ticket.toResponse() = TicketResponse(
    id = id,
    kind = kind,
    gateId = gateId,
    title = title,
    description = description,
    ownerId = ownerId,
    severity = severity,
    blocking = blocking,
    dueDate = dueDate,
    probability = probability,
    impact = impact,
    score = score,
    status = status,
)

/** POST 티켓 등록. */
data class TicketCreateRequest(
    val kind: TicketKind,
    val title: String,
    val description: String? = null,
    val ownerId: String,
    val gateId: String? = null,
    val severity: TicketSeverity,
    val blocking: Boolean,
    val dueDate: LocalDate? = null,
    val probability: Int? = null,
    val impact: Int? = null,
)

/**
 * PATCH 티켓. nullable 필드는 보낸 `null`과 생략을 구분해야 하므로 필드별 존재 여부를 함께 기록한다.
 *
 * kind는 변경할 수 없어 포함하지 않는다(보내도 무시).
 */
data class TicketPatch(
    val title: String? = null,
    val titleSet: Boolean = false,
    val description: String? = null,
    val descriptionSet: Boolean = false,
    val ownerId: String? = null,
    val ownerIdSet: Boolean = false,
    val gateId: String? = null,
    val gateIdSet: Boolean = false,
    val severity: TicketSeverity? = null,
    val severitySet: Boolean = false,
    val blocking: Boolean? = null,
    val blockingSet: Boolean = false,
    val dueDate: LocalDate? = null,
    val dueDateSet: Boolean = false,
    val probability: Int? = null,
    val probabilitySet: Boolean = false,
    val impact: Int? = null,
    val impactSet: Boolean = false,
    val status: TicketStatus? = null,
    val statusSet: Boolean = false,
) {
    val hasAny: Boolean
        get() = titleSet || descriptionSet || ownerIdSet || gateIdSet || severitySet || blockingSet ||
            dueDateSet || probabilitySet || impactSet || statusSet

    companion object {
        fun parse(node: JsonNode): TicketPatch {
            if (!node.isObject) throw invalidBody()
            var patch = TicketPatch()
            if (node.has("title")) patch = patch.copy(title = requiredText(node.get("title"), "title"), titleSet = true)
            if (node.has("description")) patch = patch.copy(description = nullableText(node.get("description"), "description"), descriptionSet = true)
            if (node.has("ownerId")) patch = patch.copy(ownerId = requiredText(node.get("ownerId"), "ownerId"), ownerIdSet = true)
            if (node.has("gateId")) patch = patch.copy(gateId = nullableText(node.get("gateId"), "gateId"), gateIdSet = true)
            if (node.has("severity")) patch = patch.copy(severity = requiredEnum(node.get("severity"), "severity", TicketSeverity.entries), severitySet = true)
            if (node.has("blocking")) patch = patch.copy(blocking = requiredBoolean(node.get("blocking"), "blocking"), blockingSet = true)
            if (node.has("dueDate")) patch = patch.copy(dueDate = nullableDate(node.get("dueDate"), "dueDate"), dueDateSet = true)
            if (node.has("probability")) patch = patch.copy(probability = nullableInt(node.get("probability"), "probability"), probabilitySet = true)
            if (node.has("impact")) patch = patch.copy(impact = nullableInt(node.get("impact"), "impact"), impactSet = true)
            if (node.has("status")) patch = patch.copy(status = requiredEnum(node.get("status"), "status", TicketStatus.entries), statusSet = true)
            if (!patch.hasAny) {
                throw PlmException.invalidInput(ViolationCode.REQUIRED, "body", "변경할 필드를 하나 이상 보내야 합니다.")
            }
            return patch
        }

        private fun invalidBody() = PlmException.invalidInput(
            "입력값을 확인하세요.",
            Violation(ViolationCode.INVALID_FORMAT, "요청 본문은 JSON 객체여야 합니다."),
        )

        private fun format(field: String) =
            PlmException.invalidInput("입력값을 확인하세요.", Violation(ViolationCode.INVALID_FORMAT, "값의 형식이 올바르지 않습니다.", field))

        private fun required(node: JsonNode?, field: String): Violation =
            Violation(ViolationCode.REQUIRED, "필수 값입니다.", field)

        private fun requiredText(node: JsonNode?, field: String): String {
            if (node == null || node.isNull) throw PlmException.invalidInput("입력값을 확인하세요.", required(node, field))
            if (!node.isTextual) throw format(field)
            return node.asText()
        }

        private fun nullableText(node: JsonNode?, field: String): String? {
            if (node == null || node.isNull) return null
            if (!node.isTextual) throw format(field)
            return node.asText()
        }

        private fun requiredBoolean(node: JsonNode?, field: String): Boolean {
            if (node == null || node.isNull) throw PlmException.invalidInput("입력값을 확인하세요.", required(node, field))
            if (!node.isBoolean) throw format(field)
            return node.asBoolean()
        }

        private fun nullableInt(node: JsonNode?, field: String): Int? {
            if (node == null || node.isNull) return null
            if (!node.isIntegralNumber || !node.canConvertToInt()) throw format(field)
            return node.asInt()
        }

        private fun nullableDate(node: JsonNode?, field: String): LocalDate? {
            if (node == null || node.isNull) return null
            if (!node.isTextual) throw format(field)
            return try {
                LocalDate.parse(node.asText())
            } catch (e: DateTimeParseException) {
                throw format(field)
            }
        }

        private fun <E : Enum<E>> requiredEnum(node: JsonNode?, field: String, entries: List<E>): E {
            if (node == null || node.isNull) throw PlmException.invalidInput("입력값을 확인하세요.", required(node, field))
            if (!node.isTextual) throw format(field)
            val text = node.asText()
            return entries.firstOrNull { it.name == text } ?: throw format(field)
        }
    }
}
