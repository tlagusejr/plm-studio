package studio.plm.pms.tracker

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pms.api.GateAccess
import studio.plm.pms.api.GateStatus
import studio.plm.pms.api.LockedProjectScope
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.ProjectWriteResponse
import java.time.LocalDate

/**
 * 이슈·리스크 티켓 쓰기. 각 메서드는 별도 프록시의 @Transactional 경계이며 첫 업무 호출은 항상
 * [ProjectAccess.lockForWrite]다.
 */
@Service
class TicketWriteService(
    private val projects: ProjectAccess,
    private val gates: GateAccess,
    private val tickets: TicketRepository,
    private val audit: AuditLogService,
) {

    @Transactional
    fun create(
        projectId: String,
        expectedVersion: Long,
        request: TicketCreateRequest,
        actor: Actor,
    ): ProjectWriteResponse<TicketResponse> {
        val scope = projects.lockForWrite(projectId, actor, expectedVersion)
        requireWritable(scope)
        if (scope.role != ProjectRole.PM && scope.role != ProjectRole.MEMBER) {
            throw PlmException.forbidden("PM과 MEMBER만 티켓을 등록할 수 있습니다.")
        }
        if (scope.role == ProjectRole.MEMBER) {
            if (request.ownerId != actor.userId) throw PlmException.forbidden("MEMBER는 자신을 담당자로 지정해야 합니다.")
            if (request.blocking) throw PlmException.forbidden("MEMBER는 차단 티켓을 등록할 수 없습니다.")
        }
        val title = requireTitle(request.title)
        val description = normalizeDescription(request.description)
        requireMemberOwner(projectId, request.ownerId)
        val gateId = request.gateId?.also { requireAttachableGate(projectId, it, currentGateId = null) }
        validateQuantifiers(request.kind, request.probability, request.impact)

        val ticket = tickets.saveAndFlush(
            Ticket(
                projectId = projectId,
                gateId = gateId,
                kind = request.kind,
                title = title,
                description = description,
                ownerId = request.ownerId,
                severity = request.severity,
                probability = request.probability,
                impact = request.impact,
                dueDate = request.dueDate ?: scope.endDate,
                blocking = request.blocking,
                status = TicketStatus.OPEN,
            ),
        )
        audit.record(
            actorId = actor.userId,
            scope = PmsRefs.scope(projectId),
            subject = PmsRefs.ticket(ticket.id),
            action = "TICKET_CREATED",
            beforeState = null,
            afterState = describe(ticket),
        )
        val version = projects.finishWrite(projectId)
        return ProjectWriteResponse(projectId, version, ticket.toResponse())
    }

    @Transactional
    fun update(
        projectId: String,
        ticketId: String,
        expectedVersion: Long,
        patch: TicketPatch,
        actor: Actor,
    ): ProjectWriteResponse<TicketResponse> {
        val scope = projects.lockForWrite(projectId, actor, expectedVersion)
        requireWritable(scope)
        val ticket = tickets.findByIdAndProjectId(ticketId, projectId)
            ?: throw PlmException.notFound("티켓을 찾을 수 없습니다.")
        checkUpdatePermission(scope, ticket, patch, actor)
        if (!patch.hasAny) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "body", "변경할 필드를 하나 이상 보내야 합니다.")
        }

        val newTitle = if (patch.titleSet) requireTitle(patch.title!!) else ticket.title
        val newDescription = if (patch.descriptionSet) normalizeDescription(patch.description) else ticket.description
        val newOwnerId = if (patch.ownerIdSet) {
            requireMemberOwner(projectId, patch.ownerId!!)
            patch.ownerId!!
        } else {
            ticket.ownerId
        }
        val newGateId = if (patch.gateIdSet) {
            patch.gateId?.also { requireAttachableGate(projectId, it, currentGateId = ticket.gateId) }
        } else {
            ticket.gateId
        }
        val newSeverity = if (patch.severitySet) patch.severity!! else ticket.severity
        val newBlocking = if (patch.blockingSet) patch.blocking!! else ticket.blocking
        val newDueDate = if (patch.dueDateSet) patch.dueDate ?: scope.endDate else ticket.dueDate
        val newProbability = if (patch.probabilitySet) patch.probability else ticket.probability
        val newImpact = if (patch.impactSet) patch.impact else ticket.impact
        val newStatus = if (patch.statusSet) patch.status!! else ticket.status
        validateQuantifiers(ticket.kind, newProbability, newImpact)
        if (newStatus != ticket.status && !ticket.status.canMoveTo(newStatus)) {
            throw PlmException.invalidTransition("${ticket.status.name} 상태의 티켓은 ${newStatus.name} 상태로 바꿀 수 없습니다.")
        }

        val before = describe(ticket)
        ticket.title = newTitle
        ticket.description = newDescription
        ticket.ownerId = newOwnerId
        ticket.gateId = newGateId
        ticket.severity = newSeverity
        ticket.blocking = newBlocking
        ticket.dueDate = newDueDate
        ticket.probability = newProbability
        ticket.impact = newImpact
        ticket.status = newStatus
        tickets.flush()
        audit.record(
            actorId = actor.userId,
            scope = PmsRefs.scope(projectId),
            subject = PmsRefs.ticket(ticket.id),
            action = "TICKET_UPDATED",
            beforeState = before,
            afterState = describe(ticket),
        )
        val version = projects.finishWrite(projectId)
        return ProjectWriteResponse(projectId, version, ticket.toResponse())
    }

    /** PM은 전체, MEMBER는 자신이 담당한 티켓의 내용·상태만 바꾼다(담당자·blocking 변경은 PM). */
    private fun checkUpdatePermission(scope: LockedProjectScope, ticket: Ticket, patch: TicketPatch, actor: Actor) {
        when (scope.role) {
            ProjectRole.PM -> Unit
            ProjectRole.MEMBER -> {
                if (ticket.ownerId != actor.userId) {
                    throw PlmException.forbidden("MEMBER는 자신이 담당한 티켓만 수정할 수 있습니다.")
                }
                if (patch.ownerIdSet && patch.ownerId != ticket.ownerId) {
                    throw PlmException.forbidden("담당자 변경은 PM만 할 수 있습니다.")
                }
                if (patch.blockingSet && patch.blocking != ticket.blocking) {
                    throw PlmException.forbidden("차단 여부 변경은 PM만 할 수 있습니다.")
                }
            }
            else -> throw PlmException.forbidden("PM과 MEMBER만 티켓을 수정할 수 있습니다.")
        }
    }

    private fun requireWritable(scope: LockedProjectScope) {
        if (!scope.status.writable) throw PlmException.invalidTransition("종료된 프로젝트는 변경할 수 없습니다.")
    }

    private fun requireTitle(raw: String): String {
        val title = raw.trim()
        if (title.isEmpty()) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "title", "티켓 제목을 입력하세요.")
        }
        if (title.length > MAX_TITLE) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "title", "티켓 제목은 ${MAX_TITLE}자 이하입니다.")
        }
        return title
    }

    private fun normalizeDescription(raw: String?): String? {
        val description = raw?.trim()?.takeIf { it.isNotEmpty() }
        if ((description?.length ?: 0) > MAX_DESCRIPTION) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "description", "설명은 ${MAX_DESCRIPTION}자 이하입니다.")
        }
        return description
    }

    private fun requireMemberOwner(projectId: String, ownerId: String) {
        try {
            projects.requireMember(projectId, ownerId)
        } catch (e: PlmException) {
            if (e.code != ErrorCode.INVALID_INPUT) throw e
            throw PlmException.invalidInput(
                "담당자를 확인하세요.",
                Violation(ViolationCode.REFERENCE_NOT_FOUND, "담당자는 활성 프로젝트 멤버여야 합니다.", "ownerId", ownerId),
            )
        }
    }

    /** 통과한 게이트에는 티켓을 새로 연결하거나 옮길 수 없다. 같은 게이트를 유지하는 것은 허용한다. */
    private fun requireAttachableGate(projectId: String, gateId: String, currentGateId: String?) {
        val gate = gates.requireGate(projectId, gateId)
        if (gate.status == GateStatus.PASSED && gate.id != currentGateId) {
            throw PlmException.invalidTransition("통과한 게이트에는 티켓을 연결할 수 없습니다.")
        }
    }

    private fun validateQuantifiers(kind: TicketKind, probability: Int?, impact: Int?) {
        val violations = buildList {
            if (kind == TicketKind.RISK) {
                if (probability == null) {
                    add(Violation(ViolationCode.REQUIRED, "리스크 발생확률은 1~5 사이여야 합니다.", "probability"))
                } else if (probability !in 1..5) {
                    add(Violation(ViolationCode.OUT_OF_RANGE, "리스크 발생확률은 1~5 사이여야 합니다.", "probability"))
                }
                if (impact == null) {
                    add(Violation(ViolationCode.REQUIRED, "리스크 영향도는 1~5 사이여야 합니다.", "impact"))
                } else if (impact !in 1..5) {
                    add(Violation(ViolationCode.OUT_OF_RANGE, "리스크 영향도는 1~5 사이여야 합니다.", "impact"))
                }
            } else {
                if (probability != null) {
                    add(Violation(ViolationCode.INVALID_FORMAT, "ISSUE에는 probability를 지정할 수 없습니다.", "probability"))
                }
                if (impact != null) {
                    add(Violation(ViolationCode.INVALID_FORMAT, "ISSUE에는 impact를 지정할 수 없습니다.", "impact"))
                }
            }
        }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("티켓 입력값을 확인하세요.", *violations.toTypedArray())
    }

    private fun describe(ticket: Ticket): String =
        "status=${ticket.status},kind=${ticket.kind},severity=${ticket.severity},blocking=${ticket.blocking}," +
            "owner=${ticket.ownerId},gate=${ticket.gateId ?: "-"},p=${ticket.probability ?: "-"},i=${ticket.impact ?: "-"}," +
            "due=${ticket.dueDate}"

    private companion object {
        const val MAX_TITLE = 200
        const val MAX_DESCRIPTION = 2000
    }
}
