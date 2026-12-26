package studio.plm.pms.tracker

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.user.Actor
import studio.plm.pms.api.GateAccess
import studio.plm.pms.api.GateStatus
import studio.plm.pms.api.GateView
import studio.plm.pms.api.LockedProjectScope
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.ProjectWriteResponse
import studio.plm.pms.api.emptyPatch
import studio.plm.pms.api.findMember
import studio.plm.pms.api.requireTitle
import studio.plm.pms.api.requireWritable
import java.time.LocalDate

/**
 * 이슈·리스크 티켓 쓰기. 각 메서드는 별도 프록시의 @Transactional 경계이며, 첫 업무 호출은
 * [ProjectAccess.lockForWriteAuthorized]다. 확인 순서는 프로젝트 존재(404) → 멤버(403) →
 * authorize의 하위 소속(404)·행위 권한(403) → 버전(409 STALE_VERSION) → 종료 상태·전이(409)다.
 */
@Service
class TicketWriteService(
    private val projects: ProjectAccess,
    private val gates: GateAccess,
    private val tickets: TicketRepository,
    private val audit: AuditLogService,
    private val notifications: NotificationOutbox,
) {

    @Transactional
    fun create(
        projectId: String,
        expectedVersion: Long,
        request: TicketCreateRequest,
        actor: Actor,
    ): ProjectWriteResponse<TicketResponse> {
        var checkedGate: GateView? = null
        val scope = projects.lockForWriteAuthorized(projectId, actor, expectedVersion) { locked ->
            // ① 하위 자원 소속 (404)
            checkedGate = request.gateId?.let { gates.requireGate(projectId, it) }
            // ② 행위 권한 (403)
            checkCreatePermission(locked, request, actor)
        }
        scope.requireWritable()
        val title = requireTitle(request.title, TITLE_SUBJECT)
        val description = normalizeDescription(request.description)
        requireMemberOwner(projectId, request.ownerId)
        val gateId = checkedGate?.also { requireAttachableGate(it, currentGateId = null) }?.id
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
                dueDate = request.dueDate,
                blocking = request.blocking,
                status = TicketStatus.OPEN,
            ),
        )
        notifications.assigned(actor, null, ticket.ownerId, PmsRefs.ticket(ticket.id), PmsRefs.scope(projectId), expectedVersion)
        return finish(ticket, "TICKET_CREATED", null, actor)
    }

    @Transactional
    fun update(
        projectId: String,
        ticketId: String,
        expectedVersion: Long,
        patch: TicketPatch,
        actor: Actor,
    ): ProjectWriteResponse<TicketResponse> {
        var found: Ticket? = null
        var requestedGate: GateView? = null
        val scope = projects.lockForWriteAuthorized(projectId, actor, expectedVersion) { locked ->
            // ① 하위 소속 (404): 티켓과 PATCH의 비-null gateId가 이 프로젝트 게이트인지
            val ticket = findTicket(projectId, ticketId)
            found = ticket
            if (patch.gateIdSet) requestedGate = patch.gateId?.let { gates.requireGate(projectId, it) }
            // ② 행위 권한 (403)
            checkUpdatePermission(locked, ticket, patch, actor)
        }
        scope.requireWritable()
        val ticket = checkNotNull(found)
        if (!patch.hasAny) throw emptyPatch()

        val change = resolve(projectId, ticket, patch, requestedGate)
        validateQuantifiers(ticket.kind, change.probability, change.impact)
        ticket.status.requireMoveTo(change.status)
        if (ticket.status == TicketStatus.RESOLVED && change.status in TicketStatus.UNRESOLVED) {
            requireReopenable(projectId, change, requestedGate)
        }

        val before = describe(ticket)
        val previousOwner = ticket.ownerId
        change.applyTo(ticket)
        tickets.flush()
        notifications.assigned(actor, previousOwner, ticket.ownerId, PmsRefs.ticket(ticket.id), PmsRefs.scope(projectId), expectedVersion)
        return finish(ticket, "TICKET_UPDATED", before, actor)
    }

    /** PATCH를 현재 값과 합친 결과. 보내지 않은 필드는 티켓의 값을 그대로 갖는다. */
    private class TicketChange(
        val title: String,
        val description: String?,
        val ownerId: String,
        val gateId: String?,
        val severity: TicketSeverity,
        val blocking: Boolean,
        val dueDate: LocalDate?,
        val probability: Int?,
        val impact: Int?,
        val status: TicketStatus,
    ) {
        fun applyTo(ticket: Ticket) {
            ticket.title = title
            ticket.description = description
            ticket.ownerId = ownerId
            ticket.gateId = gateId
            ticket.severity = severity
            ticket.blocking = blocking
            ticket.dueDate = dueDate
            ticket.probability = probability
            ticket.impact = impact
            ticket.status = status
        }
    }

    /**
     * 보낸 필드를 제목 → 설명 → 담당자 → 게이트 순으로 검사해 합친다. 여러 필드가 틀리면 이 순서의 첫 오류가 나간다.
     *
     * [requestedGate]는 authorize에서 소속을 확인한 게이트다. PASSED 전이 검사는 버전 비교 뒤 여기서 한다.
     */
    private fun resolve(projectId: String, ticket: Ticket, patch: TicketPatch, requestedGate: GateView?) = TicketChange(
        title = if (patch.titleSet) requireTitle(patch.title!!, TITLE_SUBJECT) else ticket.title,
        description = if (patch.descriptionSet) normalizeDescription(patch.description) else ticket.description,
        ownerId = if (patch.ownerIdSet) patch.ownerId!!.also { requireMemberOwner(projectId, it) } else ticket.ownerId,
        gateId = if (patch.gateIdSet) {
            requestedGate?.let { requireAttachableGate(it, currentGateId = ticket.gateId) }
            patch.gateId
        } else {
            ticket.gateId
        },
        severity = if (patch.severitySet) patch.severity!! else ticket.severity,
        blocking = if (patch.blockingSet) patch.blocking!! else ticket.blocking,
        dueDate = if (patch.dueDateSet) patch.dueDate else ticket.dueDate,
        probability = if (patch.probabilitySet) patch.probability else ticket.probability,
        impact = if (patch.impactSet) patch.impact else ticket.impact,
        status = if (patch.statusSet) patch.status!! else ticket.status,
    )

    /** RESOLVED에서 미해결 상태로 재오픈할 때 최종 담당자 멤버십과 연결 게이트 통과 여부를 다시 검증한다. */
    private fun requireReopenable(projectId: String, change: TicketChange, requestedGate: GateView?) {
        requireMemberOwner(projectId, change.ownerId)
        val gate = requestedGate ?: change.gateId?.let { gates.requireGate(projectId, it) }
        if (gate?.status == GateStatus.PASSED) {
            throw PlmException.invalidTransition("통과한 게이트의 티켓은 다시 열 수 없습니다.")
        }
    }

    /** 감사 기록을 남기고 프로젝트 버전을 올린 뒤 응답을 만든다. */
    private fun finish(ticket: Ticket, action: String, before: String?, actor: Actor): ProjectWriteResponse<TicketResponse> {
        audit.record(
            actorId = actor.userId,
            scope = PmsRefs.scope(ticket.projectId),
            subject = PmsRefs.ticket(ticket.id),
            action = action,
            beforeState = before,
            afterState = describe(ticket),
        )
        val version = projects.finishWrite(ticket.projectId)
        return ProjectWriteResponse(ticket.projectId, version, ticket.toResponse())
    }

    private fun findTicket(projectId: String, ticketId: String): Ticket =
        EntityIds.findCanonical(ticketId) { tickets.findByIdAndProjectId(it, projectId) }
            ?: throw PlmException.notFound("티켓을 찾을 수 없습니다.")

    /** PM과 MEMBER가 등록하되 MEMBER는 자신 담당·blocking=false로만 등록한다. */
    private fun checkCreatePermission(scope: LockedProjectScope, request: TicketCreateRequest, actor: Actor) {
        if (scope.role != ProjectRole.PM && scope.role != ProjectRole.MEMBER) {
            throw PlmException.forbidden("PM과 MEMBER만 티켓을 등록할 수 있습니다.")
        }
        if (scope.role == ProjectRole.MEMBER) {
            if (request.ownerId != actor.userId) throw PlmException.forbidden("MEMBER는 자신을 담당자로 지정해야 합니다.")
            if (request.blocking) throw PlmException.forbidden("MEMBER는 차단 티켓을 등록할 수 없습니다.")
        }
    }

    /**
     * PM은 전체, MEMBER는 자신이 담당한 티켓의 내용·상태만 바꾼다.
     * 담당자·blocking·연결 게이트 변경은 PM만 할 수 있다.
     */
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
                if (patch.gateIdSet && patch.gateId != ticket.gateId) {
                    throw PlmException.forbidden("연결 게이트 변경은 PM만 할 수 있습니다.")
                }
            }
            else -> throw PlmException.forbidden("PM과 MEMBER만 티켓을 수정할 수 있습니다.")
        }
    }

    private fun normalizeDescription(raw: String?): String? {
        val description = raw?.trim()?.takeIf { it.isNotEmpty() }
        if ((description?.length ?: 0) > MAX_DESCRIPTION) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "description", "설명은 ${MAX_DESCRIPTION}자 이하입니다.")
        }
        return description
    }

    private fun requireMemberOwner(projectId: String, ownerId: String) {
        projects.findMember(projectId, ownerId) ?: throw PlmException.invalidInput(
            "담당자를 확인하세요.",
            Violation(ViolationCode.REFERENCE_NOT_FOUND, "담당자는 활성 프로젝트 멤버여야 합니다.", "ownerId", ownerId),
        )
    }

    /** 통과한 게이트에는 티켓을 새로 연결하거나 옮길 수 없다. 같은 게이트를 유지하는 것은 허용한다. */
    private fun requireAttachableGate(gate: GateView, currentGateId: String?) {
        if (gate.status == GateStatus.PASSED && gate.id != currentGateId) {
            throw PlmException.invalidTransition("통과한 게이트에는 티켓을 연결할 수 없습니다.")
        }
    }

    private fun validateQuantifiers(kind: TicketKind, probability: Int?, impact: Int?) {
        val violations = listOfNotNull(
            quantifierViolation(kind, "probability", "발생확률은", probability),
            quantifierViolation(kind, "impact", "영향도는", impact),
        )
        if (violations.isNotEmpty()) throw PlmException.invalidInput("티켓 입력값을 확인하세요.", *violations.toTypedArray())
    }

    /** RISK는 1~5가 필수이고 ISSUE는 값을 가질 수 없다. */
    private fun quantifierViolation(kind: TicketKind, field: String, label: String, value: Int?): Violation? = when {
        kind != TicketKind.RISK ->
            value?.let { Violation(ViolationCode.INVALID_FORMAT, "ISSUE에는 ${field}를 지정할 수 없습니다.", field) }
        value == null -> Violation(ViolationCode.REQUIRED, "리스크 $label 1~5 사이여야 합니다.", field)
        value !in 1..5 -> Violation(ViolationCode.OUT_OF_RANGE, "리스크 $label 1~5 사이여야 합니다.", field)
        else -> null
    }

    private fun describe(ticket: Ticket): String =
        "status=${ticket.status},kind=${ticket.kind},severity=${ticket.severity},blocking=${ticket.blocking}," +
            "owner=${ticket.ownerId},gate=${ticket.gateId ?: "-"},p=${ticket.probability ?: "-"},i=${ticket.impact ?: "-"}," +
            "due=${ticket.dueDate ?: "-"}"

    private companion object {
        const val TITLE_SUBJECT = "티켓"
        const val MAX_DESCRIPTION = 2000
    }
}
