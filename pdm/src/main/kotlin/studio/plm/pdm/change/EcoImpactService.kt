package studio.plm.pdm.change

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcoImpact
import studio.plm.pdm.api.EcoImpactItem
import studio.plm.pdm.api.EcoImpactStatus
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmBomImpactSource
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmRefs

/** 저장된 ECO의 대상별 영향 조회. 상태·감사·scopeVersion을 바꾸지 않는다. */
@Service
class EcoImpactService(
    private val access: PdmAccess,
    private val ecos: PdmEcoRepository,
    private val items: PdmEcoItemRepository,
    private val views: EcoViews,
    private val source: PdmBomImpactSource,
) {
    /** 여러 번 나눠 읽은 값이 같은 시점의 것이 되도록 REPEATABLE READ로 읽는다. */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun get(scopeId: String, ecoId: String, actor: Actor): PdmItemResponse<EcoImpact> {
        val scope = access.requireRead(scopeId, actor)
        val eco = EntityIds.findCanonical(ecoId) { ecos.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")
        return PdmItemResponse(scope.version, impactOf(eco))
    }

    /** 지금 저장된 대상과 최신 발행본으로 계산한다. 조회 권한과 필요한 잠금은 호출자가 맡는다. */
    internal fun impactOf(eco: PdmEco): EcoImpact {
        val stored = items.findAllByEcoIdOrderBySortNoAscIdAsc(eco.id)
        val comparable = views.toReleaseItems(stored).filter { it.fromRevisionId != null }.groupBy { it.entityType }
        val usages = source.usagesOfReleased(eco.scopeId, comparable[PdmRefs.PART].orEmpty())
        val changes = source.lineChanges(comparable[PdmRefs.BOM].orEmpty())
        val result = views.ecoView(eco, stored).items.zip(stored) { target, item ->
            val usage = usages[item.fromRevisionId]
            val status = when {
                item.entityType !in COMPARED -> EcoImpactStatus.NOT_APPLICABLE
                item.fromRevisionId == null -> EcoImpactStatus.FIRST_RELEASE
                usage?.partial == true -> EcoImpactStatus.PARTIAL
                else -> EcoImpactStatus.CALCULATED
            }
            EcoImpactItem(target, status, usage?.paths, usage?.supersededBomRevisionIds, changes[item.toRevisionId])
        }
        return EcoImpact(eco.id, result.any { it.status == EcoImpactStatus.PARTIAL }, result)
    }

    private companion object {
        val COMPARED = setOf(PdmRefs.PART, PdmRefs.BOM)
    }
}
