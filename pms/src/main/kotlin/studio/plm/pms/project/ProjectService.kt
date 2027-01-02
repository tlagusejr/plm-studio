package studio.plm.pms.project

import com.fasterxml.jackson.annotation.JsonSetter
import com.fasterxml.jackson.annotation.JsonUnwrapped
import com.fasterxml.jackson.annotation.Nulls
import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.ApprovalQueryService
import studio.plm.core.approval.ApprovalRequestRepository
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.AuditView
import studio.plm.core.common.*
import studio.plm.core.common.ViolationCode.*
import studio.plm.core.gate.GateTargetSource
import studio.plm.core.link.ModuleLinkService
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.time.BusinessCalendar
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pms.api.*
import studio.plm.pms.gate.Gate
import studio.plm.pms.gate.GateRepository
import studio.plm.pms.wbs.*
import java.math.BigDecimal
import java.time.LocalDate
import java.time.temporal.ChronoUnit

data class MemberInput(val userId: String, val role: ProjectRole)
data class MemberPut(val role: ProjectRole)
data class ProjectCreate(
    val code: String, val name: String, val startDate: LocalDate, val endDate: LocalDate,
    val members: List<MemberInput> = emptyList(),
)
data class ProjectPatch(
    @JsonSetter(nulls = Nulls.FAIL) val name: String? = null,
    @JsonSetter(nulls = Nulls.FAIL) val startDate: LocalDate? = null,
    @JsonSetter(nulls = Nulls.FAIL) val endDate: LocalDate? = null,
)
data class ProjectCancel(val reason: String)
data class ProjectOwnerPut(val ownerId: String)
data class ProjectView(
    val id: String, val code: String, val name: String, val ownerId: String, val status: ProjectStatus,
    val currentStage: GateStage?, val progress: BigDecimal, val startDate: LocalDate, val endDate: LocalDate,
    val myRole: ProjectRole?, val projectVersion: Long,
    /** 취소할 수 있는 PM이 소유자와 다를 때만 값이 있다. */
    val cancelOwnerId: String?,
)
data class ProjectAuditResponse(val projectVersion: Long, val items: List<AuditView>, val hasRestrictedItems: Boolean)
data class DashboardProject(@get:JsonUnwrapped val project: ProjectView, val overdueTaskCount: Int, val blockingCount: Int)
data class Dashboard(
    val activeCount: Int, val overdueTaskCount: Int, val blockingCount: Int, val pendingMyCount: Int,
    val projects: List<DashboardProject>,
)

/** 프로젝트 표만 한 쪽인 대시보드. 네 집계와 바로가기 대상은 읽을 수 있는 프로젝트 전체에서 구한다. */
data class DashboardPage(
    val activeCount: Int, val overdueTaskCount: Int, val blockingCount: Int, val pendingMyCount: Int,
    val projects: List<DashboardProject>,
    /** 0부터 센다. */
    val page: Int, val size: Int, val totalProjects: Long, val totalPages: Int,
    /** 코드 순서로 지연 작업, 차단 티켓이 있는 첫 프로젝트. 지금 쪽에 없을 수 있다. */
    val firstOverdueProjectId: String?, val firstBlockingProjectId: String?,
)

internal fun validatePeriod(start: LocalDate, end: LocalDate, tasks: List<Task>, gates: List<Gate>) {
    if (start > end) throw PlmException.invalidInput(INVALID_DATE_RANGE, "endDate", "종료일은 시작일보다 빠를 수 없습니다.")
    val issues = buildList {
        tasks.filter { it.startDate < start || it.endDate > end }.forEach {
            add(Violation(TASK_OUT_OF_RANGE, "프로젝트 기간을 벗어난 작업입니다.", entityId = it.id))
        }
        gates.filter { it.status != GateStatus.PASSED && it.dueDate !in start..end }.forEach {
            add(Violation(GATE_DUE_OUT_OF_RANGE, "${it.stage.name} 게이트 예정일이 프로젝트 기간을 벗어납니다.", entityId = it.id))
        }
    }
    if (issues.isNotEmpty()) throw PlmException(ErrorCode.PERIOD_CONFLICT, "프로젝트 기간을 변경할 수 없습니다.", issues)
}

@Service
@Transactional(readOnly = true)
class ProjectService(
    private val projects: ProjectRepository,
    private val access: ProjectAccessService,
    private val members: MemberRepository,
    private val users: UserService,
    private val gates: GateRepository,
    private val tasks: TaskRepository,
    private val quality: QualityRead,
    private val approvals: ApprovalQueryService,
    private val requests: ApprovalRequestRepository,
    private val audit: AuditLogService,
    private val links: ModuleLinkService,
    private val calendar: BusinessCalendar,
    private val gateTargets: ObjectProvider<GateTargetSource>,
    private val notifications: NotificationOutbox,
) {
    private fun Project.view(role: ProjectRole?, rows: List<Task>) =
        ProjectView(id, code, name, ownerId, status, GateStage.entries.getOrNull(currentSeq - 1),
            Wbs(rows).view(version!!).progress, startDate, endDate, role, version!!, cancelOwner(this).takeIf { it != ownerId })

    /**
     * 프로젝트를 취소할 수 있는 사람. 이 사람이 직접 소유자를 넘길 때만 새 소유자에게 옮겨 간다.
     *
     * 그래서 다른 PM이 소유자를 넘겨받아도 취소할 수 없다. 이 사람의 계정이 비활성이면 현재 소유자가 이어받는다.
     */
    private fun cancelOwner(p: Project): String =
        p.cancelOwnerId?.takeIf { it in users.findActiveIds(listOf(it)) } ?: p.ownerId

    private fun visible(actor: Actor): List<Pair<ProjectView, List<Task>>> {
        val all = projects.findAllByOrderByCode()
        val readable = access.findReadable(all.map { it.id }.toSet(), actor)
        if (readable.isEmpty()) return emptyList()
        val rows = tasks.findAllByProjectIdIn(readable.keys).groupBy { it.projectId }
        return all.filter { it.id in readable }.map {
            val tree = rows[it.id].orEmpty()
            it.view(readable.getValue(it.id).role, tree) to tree
        }
    }

    fun list(actor: Actor) = ItemsResponse(visible(actor).map { it.first })

    fun dashboard(actor: Actor): Dashboard {
        val today = calendar.today()
        val visible = visible(actor)
        val ids = visible.filter { it.first.status.writable }.map { it.first.id }.toSet()
        val counts = if (ids.isEmpty()) emptyMap() else quality.blockingCount(ids)
        val items = visible.map { (project, rows) ->
            val overdue = if (project.id !in ids) 0 else rows.count {
                it.progress != null && BusinessCalendar.isOverdue(it.endDate, it.completed, today)
            }
            DashboardProject(project, overdue, counts[project.id] ?: 0)
        }
        return Dashboard(ids.size, items.sumOf { it.overdueTaskCount }, items.sumOf { it.blockingCount }, approvals.countMine(actor), items)
    }

    /** [dashboard]와 같은 대상·순서·집계이지만 작업 전체는 보여 줄 쪽의 프로젝트 것만 읽는다. */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun dashboardPage(page: Int, size: Int, actor: Actor): DashboardPage {
        val request = PmsPageRequests.of(page, size)
        val found = projects.findReadablePage(actor.userId, actor.isAdmin, request)
        val active = projects.findReadableActiveIds(actor.userId, actor.isAdmin)
        val ids = active.toSet()
        val overdue = if (ids.isEmpty()) emptyMap() else
            tasks.countOverdue(ids, Task.COMPLETE_PROGRESS, calendar.today()).associate { it.projectId to it.count.toInt() }
        val blocking = if (ids.isEmpty()) emptyMap() else quality.blockingCount(ids)

        val shown = found.content.map { it.id }.toSet()
        val roles = access.findReadable(shown, actor)
        val rows = if (shown.isEmpty()) emptyMap() else tasks.findAllByProjectIdIn(shown).groupBy { it.projectId }
        val items = found.content.map {
            DashboardProject(it.view(roles.getValue(it.id).role, rows[it.id].orEmpty()), overdue[it.id] ?: 0, blocking[it.id] ?: 0)
        }
        return DashboardPage(
            active.size, overdue.values.sum(), blocking.values.sum(), approvals.countMine(actor), items,
            found.number, found.size, found.totalElements, found.totalPages,
            active.firstOrNull { (overdue[it] ?: 0) > 0 }, active.firstOrNull { (blocking[it] ?: 0) > 0 },
        )
    }

    fun detail(id: String, actor: Actor): ProjectView {
        val scope = access.requireRead(id, actor)
        return access.project(id).view(scope.role, tasks.findAllByProjectId(id))
    }

    private fun validateName(name: String) {
        if (name.isBlank() || name.length > 200) throw PlmException.invalidInput(OUT_OF_RANGE, "name", "이름은 1~200자입니다.")
    }

    private fun describe(p: Project) = "name=${p.name},startDate=${p.startDate},endDate=${p.endDate}"

    /** 요청한 멤버에 소유자를 PM으로 더한 역할 목록. */
    private fun initialRoles(actor: Actor, inputs: List<MemberInput>): Map<String, ProjectRole> {
        val roles = inputs.associate { it.userId to it.role }
        if (roles.size != inputs.size) throw PlmException.duplicate("중복 멤버입니다.")
        if (roles.getOrDefault(actor.userId, ProjectRole.PM) != ProjectRole.PM)
            throw PlmException.invalidInput(OWNER_ROLE_FIXED, "members", "소유자는 PM입니다.")
        if (!roles.keys.all(EntityIds::isCanonical) || users.findActiveIds(roles.keys) != roles.keys)
            throw PlmException.invalidInput(REFERENCE_NOT_FOUND, "members", "활성 사용자만 등록할 수 있습니다.")
        return roles + (actor.userId to ProjectRole.PM)
    }

    /** 네 단계의 기한을 프로젝트 기간에 고르게 나눈다. */
    private fun initialGates(p: Project): List<Gate> {
        val days = ChronoUnit.DAYS.between(p.startDate, p.endDate) + 1
        return GateStage.entries.mapIndexed { index, stage ->
            val seq = index + 1
            Gate(p.id, seq, stage, p.startDate.plusDays((days * seq - 1) / 4))
        }
    }

    @Transactional
    fun create(actor: Actor, input: ProjectCreate): ProjectView {
        if (!input.code.matches(Regex("[A-Za-z0-9-]{2,32}"))) throw PlmException.invalidInput(INVALID_FORMAT, "code", "프로젝트 코드를 확인하세요.")
        val code = Normalizers.projectCode(input.code)
        validateName(input.name)
        validatePeriod(input.startDate, input.endDate, emptyList(), emptyList())
        if (projects.existsByCode(code)) throw PlmException.duplicate("이미 사용 중인 프로젝트 코드입니다.")
        val roles = initialRoles(actor, input.members)
        val p = projects.saveAndFlush(Project(code, input.name.trim(), actor.userId, input.startDate, input.endDate))
        members.saveAll(roles.map { (id, role) -> ProjectMember(p.id, id, role) })
        gates.saveAll(initialGates(p))
        audit.record(actor.userId, PmsRefs.scope(p.id), PmsRefs.project(p.id), "PROJECT_CREATED", afterState = p.status.name)
        return p.view(ProjectRole.PM, emptyList())
    }

    @Transactional
    fun patch(id: String, actor: Actor, version: Long, input: ProjectPatch): ProjectWriteResponse<ProjectView> {
        access.lockForWrite(id, actor, version) { it.requirePm() }.requireActive()
        val p = access.project(id)
        if (input == ProjectPatch()) throw PlmException.invalidInput("변경할 필드가 필요합니다.")
        val start = input.startDate ?: p.startDate
        val end = input.endDate ?: p.endDate
        val rows = tasks.findAllByProjectId(id)
        validatePeriod(start, end, rows, gates.findAllByProjectIdOrderBySeq(id))
        input.name?.let { validateName(it) }
        val before = describe(p)
        p.name = input.name?.trim() ?: p.name
        p.startDate = start
        p.endDate = end
        audit.record(actor.userId, PmsRefs.scope(id), PmsRefs.project(id), "PROJECT_UPDATED", before, describe(p))
        return ProjectWriteResponse(id, access.finishWrite(id), p.view(ProjectRole.PM, rows))
    }

    @Transactional
    fun cancel(id: String, actor: Actor, version: Long, reason: String): ProjectWriteResponse<ProjectView> {
        access.lockForWrite(id, actor, version) {
            it.requirePm()
            if (actor.userId != cancelOwner(access.project(id))) throw PlmException.forbidden("취소 권한을 가진 PM만 프로젝트를 취소할 수 있습니다.")
        }.requireActive()
        if (reason.isBlank() || reason.length > 1000) throw PlmException.invalidInput(OUT_OF_RANGE, "reason", "취소 사유는 1~1000자입니다.")
        if (approvals.hasPending(PmsRefs.scope(id))) throw PlmException(ErrorCode.APPROVAL_PENDING, "진행 중인 결재가 있습니다.")
        val p = access.project(id)
        p.status = ProjectStatus.CANCELLED
        audit.record(actor.userId, PmsRefs.scope(id), PmsRefs.project(id), "PROJECT_CANCELLED", "ACTIVE", "CANCELLED: ${reason.trim()}")
        return ProjectWriteResponse(id, access.finishWrite(id), p.view(ProjectRole.PM, tasks.findAllByProjectId(id)))
    }

    /**
     * 프로젝트 소유자를 다른 PM에게 넘긴다. 이전 소유자는 PM으로 남는다.
     *
     * 취소 권한은 그 권한을 가진 사람이 넘길 때만 함께 옮긴다. 이미 바뀐 소유자에게 권한만 마저 넘길 수도 있다.
     */
    @Transactional
    fun changeOwner(id: String, actor: Actor, version: Long, ownerId: String): ProjectWriteResponse<ProjectView> {
        val scope = access.lockForWrite(id, actor, version) { it.requireOwnerChange() }
        scope.requireActive()
        val role = access.findMember(id, ownerId)?.role
            ?: throw PlmException.invalidInput(REFERENCE_NOT_FOUND, "ownerId", "활성 멤버가 아닙니다.")
        if (role != ProjectRole.PM) throw PlmException.invalidInput(OWNER_ROLE_FIXED, "ownerId", "소유자는 PM이어야 합니다.")
        val p = access.project(id)
        val cancelOwner = cancelOwner(p)
        val nextCancelOwner = if (actor.userId == cancelOwner) ownerId else cancelOwner
        if (ownerId == p.ownerId && nextCancelOwner == cancelOwner)
            throw PlmException.invalidInput(DUPLICATE_VALUE, "ownerId", "이미 이 프로젝트의 소유자입니다.")
        val before = describeOwner(p)
        val previousOwner = p.ownerId
        p.ownerId = ownerId
        p.cancelOwnerId = nextCancelOwner.takeIf { it != ownerId }
        audit.record(actor.userId, PmsRefs.scope(id), PmsRefs.project(id), "PROJECT_OWNER_CHANGED", before, describeOwner(p))
        notifications.assigned(actor, previousOwner, ownerId, PmsRefs.project(id), PmsRefs.scope(id), version)
        return ProjectWriteResponse(id, access.finishWrite(id), p.view(scope.role, tasks.findAllByProjectId(id)))
    }

    /** 감사에 남길 소유자. 취소 권한이 다른 사람에게 있으면 함께 적는다. */
    private fun describeOwner(p: Project): String {
        val cancelOwner = cancelOwner(p)
        val people = users.findViews(listOf(p.ownerId, cancelOwner))
        fun name(id: String) = "${people.getValue(id).displayName}($id)"
        return "owner=${name(p.ownerId)}" + if (cancelOwner == p.ownerId) "" else ",cancelOwner=${name(cancelOwner)}"
    }

    fun members(id: String, actor: Actor): ProjectItemsResponse<ProjectMemberView> {
        val scope = access.requireRead(id, actor)
        val rows = members.findAllByProjectId(id)
        val people = users.findViews(rows.map { it.userId })
        return ProjectItemsResponse(scope.version, rows.map {
            ProjectMemberView(it.userId, people.getValue(it.userId).displayName, it.memberRole)
        }.sortedBy { it.displayName })
    }

    @Transactional
    fun member(id: String, userId: String, actor: Actor, version: Long, role: ProjectRole?): ProjectWriteResponse<Any> {
        var old: ProjectMember? = null
        val scope = access.lockForWrite(id, actor, version) {
            old = EntityIds.findCanonical(userId) { user -> members.findByProjectIdAndUserId(id, user) }
            if (old == null && role == null) throw PlmException.notFound()
            it.requirePm()
        }
        scope.requireActive()
        val before = old?.memberRole
        if (before != null && before != role) requireReleasable(scope, checkNotNull(old), userId, removing = role == null)
        val result = if (role == null) {
            members.delete(checkNotNull(old))
            DeletedResult(userId)
        } else {
            if (!EntityIds.isCanonical(userId) || userId !in users.findActiveIds(listOf(userId)))
                throw PlmException.invalidInput(REFERENCE_NOT_FOUND, "userId", "활성 사용자가 아닙니다.")
            val row = old ?: members.save(ProjectMember(id, userId, role))
            row.memberRole = role
            ProjectMemberView(userId, users.findViews(listOf(userId)).getValue(userId).displayName, role)
        }
        audit.record(actor.userId, PmsRefs.scope(id), PmsRefs.ref(PmsRefs.MEMBER, userId),
            if (role == null) "MEMBER_REMOVED" else "MEMBER_SAVED", before?.name, role?.name)
        return ProjectWriteResponse(id, access.finishWrite(id), result)
    }

    /** 기존 멤버의 역할을 바꾸거나 해제하기 전에, 그 역할에 묶인 소유권·결재·담당 업무가 없는지 확인한다. */
    private fun requireReleasable(scope: LockedProjectScope, member: ProjectMember, userId: String, removing: Boolean) {
        val id = scope.projectId
        val reason = when {
            // Compare the stored ID: MySQL's collation can match a request ID that differs in case.
            member.userId == scope.ownerId -> OWNER_ROLE_FIXED
            approvals.hasUndecidedStep(PmsRefs.scope(id), userId) -> MEMBER_PENDING_APPROVER
            // Withdrawal requires membership, regardless of the requester's current role.
            removing && hasPendingRequest(id, userId) ->
                throw PlmException(ErrorCode.REFERENCE_IN_USE, "진행 중인 결재의 상신자는 해제할 수 없습니다.")
            tasks.existsByProjectIdAndAssigneeId(id, userId) -> MEMBER_HAS_TASKS
            // The quality port only exposes a combined assignment flag.
            quality.hasAssignments(id, userId) ->
                throw PlmException(ErrorCode.REFERENCE_IN_USE, "담당 산출물 또는 미해결 티켓이 있습니다.")
            else -> return
        }
        conflict(ErrorCode.REFERENCE_IN_USE, reason, userId, "멤버에게 연결된 역할이나 담당 업무가 있습니다.")
    }

    private fun hasPendingRequest(projectId: String, userId: String) =
        requests.findAllByRequesterIdOrderBySubmittedAtDescIdDesc(userId).any {
            it.scopeRef == PmsRefs.scope(projectId) && it.status == ApprovalStatus.PENDING
        }

    /** 다른 모듈의 객체를 가리키는 기록은 그 객체를 읽을 수 있는 사람에게만 준다. 나머지에게는 몇 건이든 접근 제한 표시 하나만 준다. */
    fun audit(id: String, actor: Actor): ProjectAuditResponse {
        val project = access.requireRead(id, actor)
        val scope = PmsRefs.scope(id)
        val foreign = audit.foreignSubjects(scope)
        val readable = if (foreign.isEmpty()) emptySet() else gateTargets.orderedStream().toList().flatMap { it.readable(foreign, actor) }.toSet()
        val hidden = foreign - readable
        return ProjectAuditResponse(project.version, audit.listExcept(scope, hidden), hidden.isNotEmpty())
    }

    fun links(id: String, actor: Actor) = ProjectItemsResponse(access.requireRead(id, actor).version,
        links.listFrom(ModuleCodes.PMS, PmsRefs.PROJECT, listOf(id), actor) +
            links.listFrom(ModuleCodes.PMS, PmsRefs.GATE, gates.findAllByProjectIdOrderBySeq(id).map { it.id }, actor))
}
