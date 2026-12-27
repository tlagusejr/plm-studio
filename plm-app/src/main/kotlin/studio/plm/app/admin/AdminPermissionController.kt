package studio.plm.app.admin

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import studio.plm.pdm.api.PdmRole
import studio.plm.pms.api.ProjectRole

enum class PermissionDecision { ALLOW, CONDITIONAL, DENY }

/** [condition]은 CONDITIONAL일 때만 있고 그때는 반드시 있다. */
data class PermissionCell(val role: String, val decision: PermissionDecision, val condition: String?)

/** [basis]는 이 행위를 판정하는 서버 코드다. */
data class PermissionRow(val key: String, val action: String, val basis: String, val cells: List<PermissionCell>)

data class PermissionTable(val key: String, val title: String, val roles: List<String>, val rows: List<PermissionRow>)

data class PermissionMatrix(val tables: List<PermissionTable>)

/**
 * ADMIN이 보는 실효권한 표. 권한을 판정하거나 바꾸지 않는다.
 *
 * 실제 판정은 각 서비스에 있고 PermissionMatrixHttpTest가 모든 칸을 실제 요청과 대조한다. 권한 코드를 바꾸면 이 표도 고친다.
 */
@RestController
@RequestMapping("/api/v1/admin/permissions")
class AdminPermissionController {

    @GetMapping("/matrix")
    fun matrix(actor: Actor): PermissionMatrix {
        if (!actor.isAdmin) throw PlmException.forbidden()
        return MATRIX
    }

    private class Verdict(val decision: PermissionDecision, val condition: String? = null)

    private class TableBuilder(private val roles: List<String>) {
        val rows = mutableListOf<PermissionRow>()

        /** [verdicts]는 역할 순서대로다. */
        fun row(key: String, action: String, basis: String, vararg verdicts: Verdict) {
            require(verdicts.size == roles.size) { "$key: 역할 수와 판정 수가 다릅니다." }
            rows += PermissionRow(key, action, basis, roles.zip(verdicts) { role, it -> PermissionCell(role, it.decision, it.condition) })
        }
    }

    private companion object {
        val ALLOW = Verdict(PermissionDecision.ALLOW)
        val DENY = Verdict(PermissionDecision.DENY)
        fun only(condition: String) = Verdict(PermissionDecision.CONDITIONAL, condition)

        fun table(key: String, title: String, roles: List<Enum<*>>, rows: TableBuilder.() -> Unit): PermissionTable {
            val names = roles.map { it.name }
            return PermissionTable(key, title, names, TableBuilder(names).apply(rows).rows)
        }

        val OWN_REQUEST = only("본인이 상신한 결재")
        val CURRENT_APPROVER = only("지정된 결재자이고 현재 순번일 때")

        val MATRIX = PermissionMatrix(
            listOf(
                table("SYSTEM", "시스템 역할", listOf(SystemRole.ADMIN, SystemRole.USER)) {
                    row("ADMIN_ACCESS", "관리자 화면·API", "Actor.requireAdmin", ALLOW, DENY)
                    row("NUMBERING_RULES", "채번 규칙 조회·추가·수정", "NumberingService.list, create, update", ALLOW, DENY)
                    row("SCOPE_CREATE", "프로젝트·PDM 범위 만들기", "ProjectService.create, PdmScopeService.create", ALLOW, ALLOW)
                    row("NON_MEMBER_READ", "멤버가 아닌 프로젝트·범위 읽기", "ProjectAccessService.requireRead, PdmAccess.requireRead", ALLOW, DENY)
                    row("NON_MEMBER_WRITE", "멤버가 아닌 프로젝트·범위 쓰기", "ProjectAccessService.lockForWrite, PdmAccess.lockForWrite", DENY, DENY)
                },
                table("PROJECT", "프로젝트 역할", listOf(ProjectRole.PM, ProjectRole.MEMBER, ProjectRole.APPROVER, ProjectRole.VIEWER)) {
                    row("PROJECT_READ", "읽기", "ProjectAccessService.requireRead", ALLOW, ALLOW, ALLOW, ALLOW)
                    row("PROJECT_EDIT", "프로젝트 수정, 멤버·소유자 변경", "requirePm, requireOwnerChange", ALLOW, DENY, DENY, DENY)
                    row("PROJECT_CANCEL", "프로젝트 취소", "ProjectService.cancel", only("취소 권한 보유자"), DENY, DENY, DENY)
                    row("TASK_STRUCTURE", "작업 생성·구조 변경·삭제", "WbsService", ALLOW, DENY, DENY, DENY)
                    row("TASK_PROGRESS", "작업 진척률", "WbsService.isOwnProgressUpdate", ALLOW, only("본인 담당 리프 작업"), DENY, DENY)
                    row(
                        "GATE_SUBMIT", "게이트 상신, PDM 대상 지정", "GateService.submit, GatePdmTargetService",
                        only("지정한 PDM 대상 범위의 멤버(지정한 대상이 없는 게이트는 PM이면 상신 가능)"), DENY, DENY, DENY,
                    )
                    row("DELIVERABLE_MANAGE", "산출물 생성·수정", "DeliverableWriteService.requirePm", ALLOW, DENY, DENY, DENY)
                    row(
                        "DELIVERABLE_REVISION", "산출물 개정 작성·상신", "DeliverableWriteService.requireRevisionAuthor",
                        ALLOW, only("본인 소유 산출물"), DENY, DENY,
                    )
                    row(
                        "TICKET_CREATE", "티켓 등록", "TicketWriteService.checkCreatePermission",
                        ALLOW, only("본인 담당이고 차단이 아닌 티켓"), DENY, DENY,
                    )
                    row(
                        "TICKET_UPDATE", "티켓 수정", "TicketWriteService.checkUpdatePermission",
                        ALLOW, only("본인 담당 티켓. 담당자·차단 여부·연결 게이트는 바꿀 수 없음"), DENY, DENY,
                    )
                    row("PROJECT_DECIDE", "결재 승인·반려", "PmsDecisionHandler.requireDecider", DENY, DENY, CURRENT_APPROVER, DENY)
                    row(
                        "PROJECT_WITHDRAW", "결재 회수", "PmsDecisionHandler.requireDecider",
                        OWN_REQUEST, OWN_REQUEST, OWN_REQUEST, OWN_REQUEST,
                    )
                },
                table("PDM", "PDM 역할", listOf(PdmRole.MANAGER, PdmRole.EDITOR, PdmRole.APPROVER, PdmRole.VIEWER)) {
                    row("PDM_READ", "읽기", "PdmAccess.requireRead", ALLOW, ALLOW, ALLOW, ALLOW)
                    row("PDM_CREATE", "품목·BOM·문서·ECR·ECO 생성, 문서 체크아웃", "requireEditor", ALLOW, ALLOW, DENY, DENY)
                    row("NUMBERING_ISSUE", "자동 채번으로 번호 받기", "NumberingController.next", ALLOW, ALLOW, DENY, DENY)
                    row("PDM_DRAFT", "초안 수정·상신", "requireDraftOwner", only("본인 소유 초안"), only("본인 소유 초안"), DENY, DENY)
                    row(
                        "PDM_OWNER_CHANGE", "소유자 변경", "requireOwnerChange",
                        ALLOW, only("본인 소유이고 범위 규칙이 소유자의 변경을 허용할 때"), DENY, DENY,
                    )
                    row("PDM_MEMBERS", "멤버·소유자 변경 규칙 관리", "PdmScopeService.requireManager", ALLOW, DENY, DENY, DENY)
                    row("PDM_DECIDE", "결재 승인·반려", "PdmApprovalDecisionHandler.decide", DENY, DENY, CURRENT_APPROVER, DENY)
                    row("PDM_WITHDRAW", "결재 회수", "PdmApprovalDecisionHandler.decide", OWN_REQUEST, OWN_REQUEST, DENY, DENY)
                },
            ),
        )
    }
}
