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
import studio.plm.core.revision.LifecycleState
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.LockedPdmScope
import studio.plm.pdm.api.PdmApprovalSubject
import studio.plm.pdm.api.PdmMembershipGuard
import studio.plm.pdm.api.PdmOwnedTarget
import studio.plm.pdm.api.PdmReference
import studio.plm.pdm.api.PdmReferenceReader
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.shared.PdmReleaseCoordinator

/**
 * ECO 결재 대상. 콜백과 결정 전 잠금을 함께 맡는다.
 *
 * 잠금 순서는 ECO 행 → 릴리스 대상 마스터·개정(코디네이터)이다. 콜백에서만 상태를 바꾼다.
 */
@Component
class EcoApprovalSubject(
    private val ecos: PdmEcoRepository,
    private val items: PdmEcoItemRepository,
    private val ecns: PdmEcnRepository,
    private val coordinator: PdmReleaseCoordinator,
    private val requests: ApprovalRequestRepository,
    private val audit: AuditLogService,
    private val views: EcoViews,
) : PdmApprovalSubject {
    override val entityType: String = PdmRefs.ECO

    override fun lockForDecision(scope: LockedPdmScope, approvalId: String, subject: ExternalArtifactRef, decision: ApprovalDecision) {
        if (subject.module != ModuleCodes.PDM || subject.entityType != PdmRefs.ECO) {
            throw PlmException.notFound("ECO 결재 대상이 아닙니다.")
        }
        val eco = ecos.findByIdAndScopeIdForUpdate(subject.entityId, scope.scopeId)
            ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")
        coordinator.lock(scope.scopeId, releaseItems(eco.id))
        val request = requests.findById(approvalId).orElse(null)
        val active = request != null &&
            request.status == ApprovalStatus.PENDING &&
            request.scopeRef == PdmRefs.scope(scope.scopeId) &&
            request.subjectRef.withoutRevision() == PdmRefs.ref(PdmRefs.ECO, eco.id) &&
            eco.status == EcoStatus.IN_REVIEW &&
            eco.lastApprovalId == approvalId
        if (!active) throw PlmException.invalidTransition("현재 활성 결재가 아닙니다.")
    }

    override fun onSubmitted(context: ApprovalTransitionContext) {
        val eco = eco(context)
        if (eco.status != EcoStatus.DRAFT) throw PlmException.invalidTransition("초안 ECO만 상신할 수 있습니다.")
        eco.status = EcoStatus.IN_REVIEW
        eco.lastApprovalId = context.approvalId
        coordinator.freeze(context.scope.id, releaseItems(eco.id), context.actor)
        audit.record(context.actor.userId, context.scope, PdmRefs.ref(PdmRefs.ECO, eco.id), "PDM_ECO_SUBMITTED", EcoStatus.DRAFT.name, EcoStatus.IN_REVIEW.name)
    }

    override fun onRejected(context: ApprovalTransitionContext) = returnToDraft(context, "PDM_ECO_REJECTED")

    override fun onWithdrawn(context: ApprovalTransitionContext) = returnToDraft(context, "PDM_ECO_WITHDRAWN")

    override fun onApproved(context: ApprovalTransitionContext) {
        val eco = eco(context)
        requireInReview(eco, context)
        if (ecns.existsByEcoId(eco.id)) throw PlmException.duplicate("이미 ECN이 발행된 ECO입니다.")
        val ecoItems = items.findAllByEcoIdOrderBySortNoAscIdAsc(eco.id)
        val releaseItems = views.toReleaseItems(ecoItems)
        coordinator.requireValid(context.scope.id, releaseItems, LifecycleState.IN_REVIEW)
        views.pinLabels(eco.scopeId, ecoItems)
        coordinator.release(context.scope.id, releaseItems, context.actor)
        val ecn = ecns.saveAndFlush(
            PdmEcn(
                scopeId = eco.scopeId,
                ecoId = eco.id,
                number = "ECN-${eco.number}",
                title = eco.title,
                issuedBy = context.actor.userId,
                issuedAt = context.occurredAt,
            ),
        )
        eco.status = EcoStatus.RELEASED
        audit.record(context.actor.userId, context.scope, PdmRefs.ref(PdmRefs.ECO, eco.id), "PDM_ECO_RELEASED", EcoStatus.IN_REVIEW.name, EcoStatus.RELEASED.name)
        audit.record(context.actor.userId, context.scope, PdmRefs.ref(PdmRefs.ECN, ecn.id), "PDM_ECN_ISSUED", afterState = ecn.number)
    }

    /** 반려와 회수는 감사 동작 이름만 다르다. ECO와 대상 개정을 함께 편집 가능한 상태로 되돌린다. */
    private fun returnToDraft(context: ApprovalTransitionContext, action: String) {
        val eco = eco(context)
        requireInReview(eco, context)
        eco.status = EcoStatus.DRAFT
        coordinator.reopen(context.scope.id, releaseItems(eco.id), context.actor)
        audit.record(context.actor.userId, context.scope, PdmRefs.ref(PdmRefs.ECO, eco.id), action, EcoStatus.IN_REVIEW.name, EcoStatus.DRAFT.name)
    }

    private fun requireInReview(eco: PdmEco, context: ApprovalTransitionContext) {
        if (eco.status != EcoStatus.IN_REVIEW || eco.lastApprovalId != context.approvalId) {
            throw PlmException.invalidTransition("진행 중인 ECO 결재가 아닙니다.")
        }
    }

    private fun eco(context: ApprovalTransitionContext): PdmEco =
        ecos.findByIdAndScopeId(context.subject.entityId, context.scope.id)
            ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")

    private fun releaseItems(ecoId: String) = views.toReleaseItems(items.findAllByEcoIdOrderBySortNoAscIdAsc(ecoId))
}

/** 개정이 없는 ECO 참조. 요청에 개정이 고정되면 라우터가 NotFound로 거른다. */
@Component
class EcoReferenceReader(private val ecos: PdmEcoRepository) : PdmReferenceReader {
    override val entityType: String = PdmRefs.ECO

    override fun find(entityId: String, revisionId: String?): PdmReference? =
        ecos.findById(entityId).orElse(null)?.let { PdmReference(it.scopeId, "${it.number} ${it.title}", null) }
}

/** 발행 뒤 바뀌지 않는 ECN 참조. */
@Component
class EcnReferenceReader(private val ecns: PdmEcnRepository) : PdmReferenceReader {
    override val entityType: String = PdmRefs.ECN

    override fun find(entityId: String, revisionId: String?): PdmReference? =
        ecns.findById(entityId).orElse(null)?.let { PdmReference(it.scopeId, "${it.number} ${it.title}", null) }
}

/** 작성 중이거나 결재 중인 ECO가 남은 멤버의 해제·편집 권한 없는 역할 변경을 막는다. */
@Component
class EcoMembershipGuard(private val ecos: PdmEcoRepository) : PdmMembershipGuard {
    override fun blockers(scopeId: String, userId: String): List<Violation> =
        if (ecos.findAllByScopeIdAndOwnerIdAndStatusIn(scopeId, userId, ACTIVE_STATUSES).isEmpty()) {
            emptyList()
        } else {
            listOf(Violation(ViolationCode.MEMBER_HAS_DRAFTS, "진행 중인 ECO가 남아 있습니다.", "userId", userId))
        }

    private companion object {
        val ACTIVE_STATUSES = listOf(EcoStatus.DRAFT, EcoStatus.IN_REVIEW)
    }
}

/** ECO 소유자 변경. 결재 중이거나 발행된 ECO의 소유자는 기록이므로 바꾸지 않는다. */
@Component
class PdmEcoOwnedTarget(private val ecos: PdmEcoRepository) : PdmOwnedTarget {
    override val entityType = PdmRefs.ECO

    override fun findOwner(scopeId: String, entityId: String): String? = ecos.findByIdAndScopeId(entityId, scopeId)?.ownerId

    override fun changeOwner(scopeId: String, entityId: String, ownerId: String) {
        val target = ecos.findByIdAndScopeIdForUpdate(entityId, scopeId) ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")
        if (target.status != EcoStatus.DRAFT) throw PlmException.invalidTransition("ECO 초안일 때만 소유자를 바꿀 수 있습니다.")
        target.ownerId = ownerId
    }
}
