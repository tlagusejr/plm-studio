package studio.plm.pdm.change

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcoCancel
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.EcrStatus
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.shared.EcoCancellations
import studio.plm.pdm.shared.PdmPolicies
import studio.plm.pdm.shared.requireConfirmedNumber
import studio.plm.pdm.shared.requireRecoveryReason
import java.time.Clock

/**
 * 쓰지 않은 ECO 초안을 닫고 연결된 ECR을 다시 쓸 수 있게 한다.
 *
 * 한 번이라도 상신했거나 대상이 있거나 다른 객체가 가리키는 ECO는 취소하지 않는다. ECO 행과 번호, 승인된 ECR은 지우거나 고치지 않고
 * ECR의 현재 연결만 비운다. 이전 연결은 취소 기록과 감사에 남는다. 잠금 순서는 범위 루트 → ECO → ECR이다.
 */
@Service
class EcoCancelService(
    private val access: PdmAccess,
    private val policies: PdmPolicies,
    private val ecos: PdmEcoRepository,
    private val items: PdmEcoItemRepository,
    private val ecns: PdmEcnRepository,
    private val ecrs: PdmEcrRepository,
    private val cancellations: EcoCancellations,
    private val audit: AuditLogService,
    private val views: EcoViews,
    private val clock: Clock,
) {
    @Transactional
    fun cancel(scopeId: String, ecoId: String, actor: Actor, expected: Long, input: EcoCancel): PdmWriteResponse<EcoView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val eco = EntityIds.findCanonical(ecoId) { ecos.findByIdAndScopeId(it, scopeId) } ?: throw notFound()
            locked.requireDraftOwner(eco.ownerId, actor)
            if (!policies.ecoCancellation(scopeId)) throw PlmException.forbidden("이 범위에서는 ECO 취소를 사용하지 않습니다.")
        }
        val reason = requireRecoveryReason(input.reason)
        val eco = ecos.findByIdAndScopeIdForUpdate(ecoId, scopeId) ?: throw notFound()
        requireConfirmedNumber(input.confirmNumber, eco.number)
        requireUnused(eco)
        val ecr = ecrs.findAllByEcoIdIn(listOf(eco.id)).singleOrNull()
            ?.let { ecrs.findByIdAndScopeIdForUpdate(it.id, scopeId) ?: throw PlmException.notFound("ECR을 찾을 수 없습니다.") }
        // ECO는 승인된 ECR에서만 만들어지고 승인은 끝 상태다. 다르면 이력이 깨진 것이므로 연결을 건드리지 않는다.
        if (ecr != null && ecr.status != EcrStatus.APPROVED) throw PlmException.invalidTransition("승인된 ECR의 ECO만 취소할 수 있습니다.")

        cancellations.add(eco.id, ecr?.id, reason, actor.userId, clock.nowUtc())
        eco.status = EcoStatus.CANCELLED
        val scope = PdmRefs.scope(scopeId)
        audit.record(actor.userId, scope, PdmRefs.ref(PdmRefs.ECO, eco.id), "PDM_ECO_CANCELLED", EcoStatus.DRAFT.name, "${EcoStatus.CANCELLED.name} reason=$reason")
        if (ecr != null) {
            ecr.ecoId = null
            audit.record(actor.userId, scope, PdmRefs.ref(PdmRefs.ECR, ecr.id), "PDM_ECR_ECO_UNLINKED", beforeState = eco.number)
        }
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecoView(eco, emptyList()))
    }

    private fun requireUnused(eco: PdmEco) {
        if (eco.status != EcoStatus.DRAFT) throw PlmException.invalidTransition("ECO 초안만 취소할 수 있습니다.")
        if (eco.lastApprovalId != null || ecns.existsByEcoId(eco.id)) {
            throw PlmException.invalidTransition("상신한 적이 있는 ECO는 결재 기록을 보존해야 하므로 취소할 수 없습니다.")
        }
        if (items.findAllByEcoIdOrderBySortNoAscIdAsc(eco.id).isNotEmpty()) {
            throw PlmException.invalidTransition("대상이 있는 ECO는 취소할 수 없습니다. 대상을 모두 빼고 저장한 뒤 취소하세요.")
        }
        if (cancellations.isLinked(eco.id)) throw PlmException(ErrorCode.REFERENCE_IN_USE, "다른 업무에서 연결한 ECO는 취소할 수 없습니다.")
    }

    private fun notFound() = PlmException.notFound("ECO를 찾을 수 없습니다.")
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/ecos")
class EcoCancelController(private val service: EcoCancelService) {
    @PostMapping("/{ecoId}/cancel")
    fun cancel(
        @PathVariable scopeId: String,
        @PathVariable ecoId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: EcoCancel,
    ) = service.cancel(scopeId, ecoId, actor, expected.value, input)
}
