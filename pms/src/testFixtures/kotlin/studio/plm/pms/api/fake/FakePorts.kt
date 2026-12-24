package studio.plm.pms.api.fake

import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.approval.ApprovalDecisionCommand
import studio.plm.core.approval.ApprovalDecisionHandler
import studio.plm.core.approval.ApprovalDecisionResult
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.ApprovalScopeProbe
import studio.plm.core.approval.ApprovalTargetHandler
import studio.plm.core.approval.ApprovalTransitionContext
import studio.plm.core.approval.SubjectType
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.event.TransactionGuard
import studio.plm.core.user.Actor
import studio.plm.pms.api.BlockerItem
import studio.plm.pms.api.EvidenceItem
import studio.plm.pms.api.GateAccess
import studio.plm.pms.api.GateView
import studio.plm.pms.api.LockedProjectScope
import studio.plm.pms.api.PendingDeliverable
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectMemberView
import studio.plm.pms.api.ProjectReadScope
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.ProjectStatus
import studio.plm.pms.api.QualityRead
import java.time.LocalDate
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/** 메모리 프로젝트. 실제 DB 잠금은 흉내 내지 않으므로 경합 검증에는 쓰지 않는다. */
data class FakeProject(
    val id: String = UUID.randomUUID().toString(),
    val code: String = "FAKE-1",
    val ownerId: String,
    val members: Map<String, ProjectRole>,
    val status: ProjectStatus = ProjectStatus.ACTIVE,
    val currentGateId: String? = null,
    val version: Long = 0,
    val startDate: LocalDate = LocalDate.of(2026, 1, 1),
    val endDate: LocalDate = LocalDate.of(2026, 12, 31),
)

/** 권한·버전 규칙을 실제 계약과 같게 지키는 [ProjectAccess] fake. 롤백되면 버전도 되돌린다. */
class FakeProjectAccess : ProjectAccess {
    private val projects = ConcurrentHashMap<String, FakeProject>()

    fun put(project: FakeProject): FakeProject = project.also { projects[it.id] = it }

    fun get(projectId: String): FakeProject = projects[projectId] ?: throw PlmException.notFound("프로젝트를 찾을 수 없습니다.")

    fun clear() = projects.clear()

    override fun requireRead(projectId: String, actor: Actor): ProjectReadScope {
        val project = get(projectId)
        return project.readableBy(actor) ?: throw PlmException.forbidden("프로젝트를 볼 권한이 없습니다.")
    }

    override fun findReadable(projectIds: Set<String>, actor: Actor): Map<String, ProjectReadScope> =
        projectIds.mapNotNull { projects[it]?.readableBy(actor) }.associateBy { it.projectId }

    override fun lockForWrite(projectId: String, actor: Actor, expectedVersion: Long): LockedProjectScope =
        lockForWriteAuthorized(projectId, actor, expectedVersion) {}

    /** 계약 순서대로 멤버(403) → authorize(404·403) → 버전(409)을 확인한다. */
    override fun lockForWriteAuthorized(
        projectId: String,
        actor: Actor,
        expectedVersion: Long,
        authorize: (LockedProjectScope) -> Unit,
    ): LockedProjectScope {
        TransactionGuard.requireActive("lockForWrite")
        val project = get(projectId)
        val role = project.members[actor.userId] ?: throw PlmException.forbidden("프로젝트 멤버가 아닙니다.")
        val scope = LockedProjectScope(
            projectId, project.ownerId, role, project.status, project.currentGateId, project.version, project.startDate, project.endDate,
        )
        authorize(scope)
        if (project.version != expectedVersion) throw PlmException.staleVersion()
        return scope
    }

    override fun finishWrite(projectId: String): Long {
        TransactionGuard.requireActive("finishWrite")
        val before = get(projectId)
        val after = before.copy(version = before.version + 1)
        projects[projectId] = after
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                override fun afterCompletion(status: Int) {
                    if (status != TransactionSynchronization.STATUS_COMMITTED) projects[projectId] = before
                }
            },
        )
        return after.version
    }

    override fun requireMember(projectId: String, userId: String): ProjectMemberView {
        val role = get(projectId).members[userId]
            ?: throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, "userId", "프로젝트 멤버가 아닙니다.")
        return ProjectMemberView(userId, userId, role)
    }

    private fun FakeProject.readableBy(actor: Actor): ProjectReadScope? {
        val role = members[actor.userId]
        if (role == null && !actor.isAdmin) return null
        return ProjectReadScope(id, code, code, ownerId, role, status, version)
    }
}

class FakeGateAccess : GateAccess {
    private val gates = ConcurrentHashMap<String, GateView>()

    fun put(gate: GateView): GateView = gate.also { gates[it.id] = it }

    fun clear() = gates.clear()

    override fun requireGate(projectId: String, gateId: String): GateView =
        gates[gateId]?.takeIf { it.projectId == projectId } ?: throw PlmException.notFound("게이트를 찾을 수 없습니다.")
}

/** 기본값은 빈 결과다. 테스트가 필요한 목록만 채운다. */
class FakeQualityRead : QualityRead {
    val evidence = ConcurrentHashMap<String, List<EvidenceItem>>()
    val pending = ConcurrentHashMap<String, List<PendingDeliverable>>()
    val blockers = ConcurrentHashMap<String, List<BlockerItem>>()
    val assignedUsers: MutableSet<String> = ConcurrentHashMap.newKeySet()

    fun clear() {
        evidence.clear()
        pending.clear()
        blockers.clear()
        assignedUsers.clear()
    }

    override fun evidence(projectId: String, gateId: String) = evidence[gateId].orEmpty()
    override fun deliverableTitles(projectId: String, deliverableIds: Set<String>) =
        evidence.values.flatten().filter { it.deliverableId in deliverableIds }.associate { it.deliverableId to it.title }
    override fun pendingDeliverables(projectId: String, gateId: String) = pending[gateId].orEmpty()

    /** 프로젝트 공통 티켓은 projectId 키로, 게이트 티켓은 gateId 키로 넣는다. */
    override fun blockers(projectId: String, gateId: String) = blockers[projectId].orEmpty() + blockers[gateId].orEmpty()
    override fun blockingCount(projectIds: Set<String>) = projectIds.associateWith { blockers[it].orEmpty().size }
    override fun hasAssignments(projectId: String, userId: String) = userId in assignedUsers
}

/** W2 구현과 같은 순서(잠금 → 엔진 → finishWrite)를 한 쓰기 트랜잭션에서 실행하는 fake. */
class FakeApprovalDecisionHandler(
    private val projects: ProjectAccess,
    private val engine: ApprovalEngine,
    transactionManager: PlatformTransactionManager,
) : ApprovalDecisionHandler {
    private val tx = TransactionTemplate(transactionManager)

    override fun supports(scopeModule: String): Boolean = scopeModule == ModuleCodes.PMS

    override fun decide(command: ApprovalDecisionCommand): ApprovalDecisionResult = requireNotNull(
        tx.execute {
            projects.lockForWrite(command.scope.id, command.actor, command.expectedVersion)
            val approval = engine.decide(command.approvalId, command.scope, command.decision, command.actor, command.comment)
            ApprovalDecisionResult(command.scope, projects.finishWrite(command.scope.id), approval)
        },
    )
}

/** 지정한 유형만 지원하고 콜백을 기록하는 대상 핸들러. 자동 등록되지 않으므로 필요한 테스트가 직접 빈으로 만든다. */
class RecordingApprovalTargetHandler(private val type: SubjectType) : ApprovalTargetHandler {
    val calls = CopyOnWriteArrayList<Pair<String, ApprovalTransitionContext>>()

    override fun supports(subjectType: SubjectType): Boolean = subjectType == type
    override fun onSubmitted(context: ApprovalTransitionContext) = record("submitted", context)
    override fun onApproved(context: ApprovalTransitionContext) = record("approved", context)
    override fun onRejected(context: ApprovalTransitionContext) = record("rejected", context)
    override fun onWithdrawn(context: ApprovalTransitionContext) = record("withdrawn", context)

    private fun record(name: String, context: ApprovalTransitionContext) {
        calls += name to context
    }
}

/**
 * H1 프로브의 테스트 전용 구현. 기본은 no-op이며 [delegate]를 장벽으로 바꿔 scope 선조회와 쓰기 TX 사이를 멈춘다.
 *
 * 사용한 테스트는 끝에서 [reset]을 호출한다.
 */
class SwitchableApprovalScopeProbe : ApprovalScopeProbe {
    @Volatile
    var delegate: ApprovalScopeProbe = NO_OP

    fun reset() {
        delegate = NO_OP
    }

    override fun afterScopeResolved(approvalId: String, scope: ScopeRef) = delegate.afterScopeResolved(approvalId, scope)

    private companion object {
        val NO_OP = ApprovalScopeProbe { _, _ -> }
    }
}
