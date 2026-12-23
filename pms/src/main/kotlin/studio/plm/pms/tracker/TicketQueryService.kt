package studio.plm.pms.tracker

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectItemsResponse

/** 이슈·리스크 목록 읽기. 프로젝트 접근 권한을 먼저 확인하고 선택 필터를 적용한다. */
@Service
class TicketQueryService(
    private val projects: ProjectAccess,
    private val tickets: TicketRepository,
) {

    @Transactional(readOnly = true)
    fun list(
        projectId: String,
        kind: TicketKind?,
        status: TicketStatus?,
        gateId: String?,
        blocking: Boolean?,
        actor: Actor,
    ): ProjectItemsResponse<TicketResponse> {
        val scope = projects.requireRead(projectId, actor)
        if (gateId != null && !EntityIds.isCanonical(gateId)) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "gateId", "값의 형식이 올바르지 않습니다.")
        }
        val items = tickets.findAllByProjectIdOrderByCreatedAtAscIdAsc(projectId)
            .asSequence()
            .filter { kind == null || it.kind == kind }
            .filter { status == null || it.status == status }
            .filter { gateId == null || it.gateId == gateId }
            .filter { blocking == null || it.blocking == blocking }
            .map { it.toResponse() }
            .toList()
        return ProjectItemsResponse(scope.version, items)
    }
}
