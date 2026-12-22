package studio.plm.pms.delivery

import org.springframework.stereotype.Component
import studio.plm.core.approval.ApprovalTargetHandler
import studio.plm.core.approval.ApprovalTransitionContext
import studio.plm.core.approval.SubjectType
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.pms.api.PmsRefs

/**
 * DELIVERABLE 결재 대상 전이. 엔진과 같은 트랜잭션에서 한 번 실행된다.
 *
 * - onSubmitted: 최신 IN_WORK 리비전을 IN_REVIEW로 바꾸고 산출물에 activeRequestId를 연결한다.
 * - onApproved: 엔진이 마지막 단계 승인 때만 호출한다. 그때만 RELEASED로 전이하고 activeRequestId를 끊는다.
 *   중간 단계 승인에서는 핸들러가 불리지 않으므로 리비전은 IN_REVIEW로 남는다.
 * - onRejected: REJECTED로 전이하고 activeRequestId를 끊는다. 이후 새 개정이 필요하다.
 * - onWithdrawn: IN_WORK(DRAFT)로 되돌리고 activeRequestId를 끊는다.
 *
 * 리비전·파일 메타 변경은 모두 [RevisionService]를 통해서만 한다.
 */
@Component
class DeliverableApprovalHandler(
    private val deliverables: DeliverableRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
) : ApprovalTargetHandler {

    override fun supports(subjectType: SubjectType): Boolean =
        subjectType == SubjectType(ModuleCodes.PMS, PmsRefs.DELIVERABLE)

    override fun onSubmitted(context: ApprovalTransitionContext) {
        val deliverable = findDeliverable(context)
        val revisionId = revisionIdOf(context, deliverable)
        val revision = revisions.find(revisionId) ?: throw PlmException.notFound("리비전을 찾을 수 없습니다.")
        val latest = revisions.findLatest(PmsRefs.deliverable(deliverable.id))
        if (latest?.id != revisionId) throw PlmException.invalidTransition("최신 개정만 상신할 수 있습니다.")
        if (revision.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("DRAFT 상태의 개정만 상신할 수 있습니다.")
        }
        if (deliverable.activeRequestId != null) {
            throw PlmException(ErrorCode.APPROVAL_PENDING, "이미 진행 중인 결재가 있습니다.")
        }
        revisions.transition(revisionId, LifecycleState.IN_REVIEW, context.scope, context.actor)
        deliverable.activeRequestId = context.approvalId
        deliverables.flush()
        audit.record(
            actorId = context.actor.userId,
            scope = context.scope,
            subject = PmsRefs.deliverable(deliverable.id),
            action = "DELIVERABLE_SUBMITTED",
            beforeState = LifecycleState.IN_WORK.name,
            afterState = LifecycleState.IN_REVIEW.name,
        )
    }

    override fun onApproved(context: ApprovalTransitionContext) {
        val deliverable = findDeliverable(context)
        val revisionId = revisionIdOf(context, deliverable)
        if (deliverable.activeRequestId != context.approvalId) {
            throw PlmException.invalidTransition("승인 대기 중인 결재와 산출물이 일치하지 않습니다.")
        }
        revisions.transition(revisionId, LifecycleState.RELEASED, context.scope, context.actor)
        deliverable.activeRequestId = null
        deliverables.flush()
        audit.record(
            actorId = context.actor.userId,
            scope = context.scope,
            subject = PmsRefs.deliverable(deliverable.id),
            action = "DELIVERABLE_RELEASED",
            beforeState = LifecycleState.IN_REVIEW.name,
            afterState = LifecycleState.RELEASED.name,
        )
    }

    override fun onRejected(context: ApprovalTransitionContext) {
        val deliverable = findDeliverable(context)
        val revisionId = revisionIdOf(context, deliverable)
        if (deliverable.activeRequestId != context.approvalId) {
            throw PlmException.invalidTransition("반려 대기 중인 결재와 산출물이 일치하지 않습니다.")
        }
        revisions.transition(revisionId, LifecycleState.REJECTED, context.scope, context.actor)
        deliverable.activeRequestId = null
        deliverables.flush()
        audit.record(
            actorId = context.actor.userId,
            scope = context.scope,
            subject = PmsRefs.deliverable(deliverable.id),
            action = "DELIVERABLE_REJECTED",
            beforeState = LifecycleState.IN_REVIEW.name,
            afterState = LifecycleState.REJECTED.name,
        )
    }

    override fun onWithdrawn(context: ApprovalTransitionContext) {
        val deliverable = findDeliverable(context)
        val revisionId = revisionIdOf(context, deliverable)
        if (deliverable.activeRequestId != context.approvalId) {
            throw PlmException.invalidTransition("회수 대기 중인 결재와 산출물이 일치하지 않습니다.")
        }
        revisions.transition(revisionId, LifecycleState.IN_WORK, context.scope, context.actor)
        deliverable.activeRequestId = null
        deliverables.flush()
        audit.record(
            actorId = context.actor.userId,
            scope = context.scope,
            subject = PmsRefs.deliverable(deliverable.id),
            action = "DELIVERABLE_WITHDRAWN",
            beforeState = LifecycleState.IN_REVIEW.name,
            afterState = LifecycleState.IN_WORK.name,
        )
    }

    private fun findDeliverable(context: ApprovalTransitionContext): Deliverable {
        if (context.scope.module != ModuleCodes.PMS) throw PlmException.notFound("산출물을 찾을 수 없습니다.")
        return deliverables.findByIdAndProjectId(context.subject.entityId, context.scope.id)
            ?: throw PlmException.notFound("산출물을 찾을 수 없습니다.")
    }

    private fun revisionIdOf(context: ApprovalTransitionContext, deliverable: Deliverable): String =
        (context.subject.revisionId ?: deliverable.currentRevisionId)
            ?: throw PlmException.invalidTransition("승인 대상 리비전이 없습니다.")
}
