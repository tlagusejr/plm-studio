package studio.plm.pms.tracker

import com.fasterxml.jackson.databind.JsonNode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.pms.api.PatchFields
import studio.plm.pms.api.emptyPatch
import java.time.LocalDate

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
            val fields = PatchFields(node, ::missing)
            val patch = TicketPatch(
                title = fields.text("title"),
                titleSet = fields.has("title"),
                description = fields.text("description", nullable = true),
                descriptionSet = fields.has("description"),
                ownerId = fields.text("ownerId"),
                ownerIdSet = fields.has("ownerId"),
                gateId = fields.text("gateId", nullable = true),
                gateIdSet = fields.has("gateId"),
                severity = fields.enum("severity", TicketSeverity.entries),
                severitySet = fields.has("severity"),
                blocking = fields.boolean("blocking"),
                blockingSet = fields.has("blocking"),
                dueDate = fields.nullableDate("dueDate"),
                dueDateSet = fields.has("dueDate"),
                probability = fields.nullableInt("probability"),
                probabilitySet = fields.has("probability"),
                impact = fields.nullableInt("impact"),
                impactSet = fields.has("impact"),
                status = fields.enum("status", TicketStatus.entries),
                statusSet = fields.has("status"),
            )
            if (!patch.hasAny) throw emptyPatch()
            return patch
        }

        private fun missing(field: String) =
            PlmException.invalidInput("입력값을 확인하세요.", Violation(ViolationCode.REQUIRED, "필수 값입니다.", field))
    }
}
