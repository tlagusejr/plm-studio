package studio.plm.pms.gate

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.*
import studio.plm.core.common.*
import studio.plm.core.gate.*
import studio.plm.pms.api.*
import studio.plm.pms.project.*

@Service
class PmsDecisionHandler(
    private val projects: ProjectAccessService,
    private val requests: ApprovalRequestRepository,
    private val steps: ApprovalStepRepository,
    private val quality: QualityRead,
    private val gateAccess: GateAccessService,
    private val pdmTargets: GatePdmTargetService,
    private val engine: ApprovalEngine,
) : ApprovalDecisionHandler {
    override fun supports(scopeModule: String) = scopeModule == ModuleCodes.PMS

    @Transactional
    override fun decide(command: ApprovalDecisionCommand): ApprovalDecisionResult = with(command) {
        lateinit var request: ApprovalRequest
        val locked = projects.lockForWrite(scope.id, actor, expectedVersion) { project ->
            request = requests.findById(approvalId).orElse(null)?.takeIf {
                it.scopeRef == scope && it.subjectModule == ModuleCodes.PMS
            } ?: throw PlmException.notFound()
            requireDecider(command, request, project)
        }
        locked.requireActive()
        requireCurrentSubject(request, locked)
        // PDM 쓰기는 범위를 먼저 잠그고 결재 요청을 잠근다. 같은 순서가 되도록 엔진이 요청을 잠그기 전에 잠근다.
        if (isFinalGateApproval(command, request)) pdmTargets.lockForFinalApproval(gateAccess.get(scope.id, request.subjectId), actor)
        val view = engine.decide(approvalId, scope, decision, actor, comment)
        ApprovalDecisionResult(scope, projects.finishWrite(scope.id), view)
    }

    /** 회수는 상신자만, 승인·반려는 결재선에 있는 APPROVER만 할 수 있다. */
    private fun requireDecider(command: ApprovalDecisionCommand, request: ApprovalRequest, project: LockedProjectScope) {
        val userId = command.actor.userId
        if (command.decision == ApprovalDecision.WITHDRAW) {
            if (userId != request.requesterId) throw PlmException.forbidden()
            return
        }
        if (project.role != ProjectRole.APPROVER) throw PlmException.forbidden()
        val line = steps.findAllByRequestIdInOrderByRequestIdAscSeqAsc(listOf(command.approvalId))
        // The current step can advance while waiting for the lock. The engine checks it after the version.
        if (line.none { it.approverId == userId }) throw PlmException.forbidden()
    }

    /**
     * 이 결정으로 게이트가 통과하는지. 중간 승인·반려·회수와 순번이 아닌 사람의 승인은 PDM을 보지 않는다.
     *
     * 프로젝트를 잠근 뒤라 순번은 바뀌지 않는다. 권한은 엔진이 다시 확인한다.
     */
    private fun isFinalGateApproval(command: ApprovalDecisionCommand, request: ApprovalRequest): Boolean {
        if (command.decision != ApprovalDecision.APPROVE || request.subjectType != PmsRefs.GATE) return false
        val last = steps.findAllByRequestIdInOrderByRequestIdAscSeqAsc(listOf(request.id)).last()
        return request.currentSeq == last.seq && last.approverId == command.actor.userId
    }

    /** 결재 대상이 현재 게이트이거나 현재 게이트에서 결재 중인 산출물이어야 한다. */
    private fun requireCurrentSubject(request: ApprovalRequest, project: LockedProjectScope) {
        val projectId = project.projectId
        when (request.subjectType) {
            PmsRefs.GATE -> {
                val gate = gateAccess.get(projectId, request.subjectId)
                if (gate.id != project.currentGateId || gate.status != GateStatus.IN_REVIEW || gate.activeRequestId != request.id)
                    throw PlmException.invalidTransition("현재 게이트의 대기 요청이 아닙니다.")
            }
            PmsRefs.DELIVERABLE -> {
                val gateId = project.currentGateId ?: throw PlmException.invalidTransition("진행 중인 게이트가 없습니다.")
                val pending = quality.pendingDeliverables(projectId, gateId)
                if (pending.none { it.approvalId == request.id && it.deliverableId == request.subjectId })
                    throw PlmException.invalidTransition("현재 산출물의 대기 요청이 아닙니다.")
            }
            else -> throw PlmException.notFound()
        }
    }
}

@Service
class GateApprovalHandler(
    private val access: GateAccessService,
    private val gates: GateRepository,
    private val projects: ProjectAccessService,
    private val rules: GateRules,
    private val pdmTargets: GatePdmTargetService,
    private val chain: GatePassChain,
    private val events: GatePassedEventPublisher,
) : ApprovalTargetHandler {
    override fun supports(subjectType: SubjectType) = subjectType == SubjectType(ModuleCodes.PMS, PmsRefs.GATE)

    override fun onSubmitted(context: ApprovalTransitionContext) {
        val gate = access.get(context.scope.id, context.subject.entityId)
        if (gate.status != GateStatus.OPEN) throw PlmException.invalidTransition("열린 게이트만 상신할 수 있습니다.")
        gate.activeRequestId = context.approvalId
        gate.status = GateStatus.IN_REVIEW
    }

    private fun pending(context: ApprovalTransitionContext): Gate =
        access.get(context.scope.id, context.subject.entityId).takeIf {
            it.activeRequestId == context.approvalId && it.status == GateStatus.IN_REVIEW
        } ?: throw PlmException.invalidTransition("게이트 결재가 일치하지 않습니다.")

    override fun onApproved(context: ApprovalTransitionContext) {
        val gate = pending(context)
        val refs = rules.verify(gate, context.actor).requireEligible()
        val project = projects.project(gate.projectId)
        val next = gates.findByProjectIdAndSeq(project.id, gate.seq + 1)
        val targets = pdmTargets.requireSealed(gate)
        val result = try {
            chain.pass(GatePassContext(context.scope, gate.id, gate.stage.name, context.actor.userId, refs, targets))
        } catch (e: PlmException) {
            throw pdmTargets.hideTargets(e, targets)
        }
        check(result.revisionRefs.containsAll(targets.map { it.ref })) { "지정한 PDM 대상이 기준선에 담기지 않았습니다." }
        gate.baselineId = result.baselineId
        gate.activeRequestId = null
        gate.passedAt = context.occurredAt
        gate.status = GateStatus.PASSED
        project.currentSeq++
        if (gate.stage == GateStage.LAUNCH) project.status = ProjectStatus.COMPLETED
        else checkNotNull(next).status = GateStatus.OPEN
        gates.flush()
        events.publish(project.id, gate.id, result, context.actor.userId)
    }

    override fun onRejected(context: ApprovalTransitionContext) {
        val gate = pending(context)
        gate.status = GateStatus.OPEN
        gate.activeRequestId = null
    }

    override fun onWithdrawn(context: ApprovalTransitionContext) = onRejected(context)
}
