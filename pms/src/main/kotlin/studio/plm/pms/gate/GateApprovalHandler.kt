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
            if (decision == ApprovalDecision.WITHDRAW) {
                if (actor.userId != request.requesterId) throw PlmException.forbidden()
            } else {
                if (project.role != ProjectRole.APPROVER) throw PlmException.forbidden()
                val line = steps.findAllByRequestIdInOrderByRequestIdAscSeqAsc(listOf(approvalId))
                // The current step can advance while waiting for the lock. The engine checks it after the version.
                if (line.none { it.approverId == actor.userId }) throw PlmException.forbidden()
            }
        }
        locked.requireActive()
        if (request.subjectType == PmsRefs.GATE) {
            val gate = gateAccess.get(scope.id, request.subjectId)
            if (gate.id != locked.currentGateId || gate.status != GateStatus.IN_REVIEW || gate.activeRequestId != request.id)
                throw PlmException.invalidTransition("현재 게이트의 대기 요청이 아닙니다.")
        } else if (request.subjectType == PmsRefs.DELIVERABLE) {
            val gateId = locked.currentGateId ?: throw PlmException.invalidTransition("진행 중인 게이트가 없습니다.")
            if (quality.pendingDeliverables(scope.id, gateId).none {
                    it.approvalId == request.id && it.deliverableId == request.subjectId
                }) throw PlmException.invalidTransition("현재 산출물의 대기 요청이 아닙니다.")
        } else throw PlmException.notFound()
        val view = engine.decide(approvalId, scope, decision, actor, comment)
        ApprovalDecisionResult(scope, projects.finishWrite(scope.id), view)
    }
}

@Service
class GateApprovalHandler(
    private val access: GateAccessService,
    private val gates: GateRepository,
    private val projects: ProjectAccessService,
    private val rules: GateRules,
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
        val result = chain.pass(GatePassContext(context.scope, gate.id, gate.stage.name, context.actor.userId, refs))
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
