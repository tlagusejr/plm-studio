package studio.plm.pdm.change

import org.springframework.stereotype.Component
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalRequestRepository
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.ApprovalTransitionContext
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.pdm.api.EcrStatus
import studio.plm.pdm.api.LockedPdmScope
import studio.plm.pdm.api.PdmApprovalSubject
import studio.plm.pdm.api.PdmMembershipGuard
import studio.plm.pdm.api.PdmOwnedTarget
import studio.plm.pdm.api.PdmReference
import studio.plm.pdm.api.PdmReferenceReader
import studio.plm.pdm.api.PdmRefs

/**
 * ECR 결재 대상. ECR 상태만 바꾼다. 품목·BOM·문서 개정을 동결·발행하지 않고 ECN도 만들지 않는다.
 *
 * 잠금 순서는 범위 루트 → ECR 행 → 결재 요청·단계다.
 */
@Component
class EcrApprovalSubject(
    private val ecrs: PdmEcrRepository,
    private val requests: ApprovalRequestRepository,
    private val audit: AuditLogService,
) : PdmApprovalSubject {
    override val entityType: String = PdmRefs.ECR

    override fun lockForDecision(scope: LockedPdmScope, approvalId: String, subject: ExternalArtifactRef, decision: ApprovalDecision) {
        if (subject.module != ModuleCodes.PDM || subject.entityType != PdmRefs.ECR) {
            throw PlmException.notFound("ECR 결재 대상이 아닙니다.")
        }
        val ecr = ecrs.findByIdAndScopeIdForUpdate(subject.entityId, scope.scopeId)
            ?: throw PlmException.notFound("ECR을 찾을 수 없습니다.")
        val request = requests.findById(approvalId).orElse(null)
        val active = request != null &&
            request.status == ApprovalStatus.PENDING &&
            request.scopeRef == PdmRefs.scope(scope.scopeId) &&
            request.subjectRef.withoutRevision() == PdmRefs.ref(PdmRefs.ECR, ecr.id) &&
            ecr.status == EcrStatus.IN_REVIEW &&
            ecr.lastApprovalId == approvalId
        if (!active) throw PlmException.invalidTransition("현재 활성 결재가 아닙니다.")
    }

    override fun onSubmitted(context: ApprovalTransitionContext) {
        val ecr = ecr(context)
        if (ecr.status != EcrStatus.DRAFT) throw PlmException.invalidTransition("초안 ECR만 상신할 수 있습니다.")
        val before = state(ecr)
        ecr.status = EcrStatus.IN_REVIEW
        ecr.lastApprovalId = context.approvalId
        record(context, ecr, "PDM_ECR_SUBMITTED", before)
    }

    override fun onApproved(context: ApprovalTransitionContext) {
        val ecr = requireInReview(context)
        val before = state(ecr)
        ecr.status = EcrStatus.APPROVED
        record(context, ecr, "PDM_ECR_APPROVED", before)
    }

    override fun onRejected(context: ApprovalTransitionContext) = returnToDraft(context, "PDM_ECR_REJECTED")

    override fun onWithdrawn(context: ApprovalTransitionContext) = returnToDraft(context, "PDM_ECR_WITHDRAWN")

    private fun returnToDraft(context: ApprovalTransitionContext, action: String) {
        val ecr = requireInReview(context)
        val before = state(ecr)
        ecr.status = EcrStatus.DRAFT
        ecr.draftRevision += 1
        record(context, ecr, action, before)
    }

    private fun requireInReview(context: ApprovalTransitionContext): PdmEcr {
        val ecr = ecr(context)
        if (ecr.status != EcrStatus.IN_REVIEW || ecr.lastApprovalId != context.approvalId) {
            throw PlmException.invalidTransition("진행 중인 ECR 결재가 아닙니다.")
        }
        return ecr
    }

    private fun ecr(context: ApprovalTransitionContext): PdmEcr =
        ecrs.findByIdAndScopeId(context.subject.entityId, context.scope.id)
            ?: throw PlmException.notFound("ECR을 찾을 수 없습니다.")

    /** 감사의 전후 값. 어느 초안을 상신하고 결정했는지 이어 볼 수 있게 초안 버전을 함께 남긴다. */
    private fun state(ecr: PdmEcr) = "${ecr.status} draftRevision=${ecr.draftRevision}"

    private fun record(context: ApprovalTransitionContext, ecr: PdmEcr, action: String, before: String) =
        audit.record(context.actor.userId, context.scope, PdmRefs.ref(PdmRefs.ECR, ecr.id), action, before, state(ecr))
}

/** 개정이 없는 ECR 참조. */
@Component
class EcrReferenceReader(private val ecrs: PdmEcrRepository) : PdmReferenceReader {
    override val entityType: String = PdmRefs.ECR

    override fun find(entityId: String, revisionId: String?): PdmReference? =
        ecrs.findById(entityId).orElse(null)?.let { PdmReference(it.scopeId, "${it.number} ${it.title}", null) }
}

/** 결재 중인 ECR의 상신자는 회수할 편집 권한이 남아야 한다. 버려진 DRAFT는 막지 않는다. */
@Component
class EcrMembershipGuard(private val ecrs: PdmEcrRepository) : PdmMembershipGuard {
    override fun blockers(scopeId: String, userId: String): List<Violation> =
        if (ecrs.existsByScopeIdAndOwnerIdAndStatus(scopeId, userId, EcrStatus.IN_REVIEW)) {
            listOf(Violation(ViolationCode.MEMBER_HAS_DRAFTS, "결재 중인 ECR이 남아 있습니다.", "userId", userId))
        } else {
            emptyList()
        }
}

/** ECR 소유자 변경. 결재 중이거나 승인된 ECR의 소유자는 기록이므로 바꾸지 않는다. */
@Component
class PdmEcrOwnedTarget(private val ecrs: PdmEcrRepository) : PdmOwnedTarget {
    override val entityType = PdmRefs.ECR

    override fun findOwner(scopeId: String, entityId: String): String? = ecrs.findByIdAndScopeId(entityId, scopeId)?.ownerId

    override fun changeOwner(scopeId: String, entityId: String, ownerId: String) {
        val target = ecrs.findByIdAndScopeIdForUpdate(entityId, scopeId) ?: throw PlmException.notFound("ECR을 찾을 수 없습니다.")
        if (target.status != EcrStatus.DRAFT) throw PlmException.invalidTransition("ECR 초안일 때만 소유자를 바꿀 수 있습니다.")
        target.ownerId = ownerId
    }
}
