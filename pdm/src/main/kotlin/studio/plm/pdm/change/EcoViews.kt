package studio.plm.pdm.change

import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.pdm.api.EcnView
import studio.plm.pdm.api.EcoItemView
import studio.plm.pdm.api.EcoRevisionRef
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.shared.PdmReleaseCoordinator
import studio.plm.pdm.shared.revisionIds

/**
 * ECO/ECN 응답 조립. 개정 상태는 core_revision의 현재 값이다. 번호·이름은 발행 때 고정한 값, 없으면 릴리스 대상 SPI의 값이다.
 *
 * 한 건도 목록과 같은 함수로 만든다. 필요한 값을 한꺼번에 읽으므로 질의 수는 건수에 따라 늘지 않는다.
 */
@Component
class EcoViews(
    private val revisions: RevisionService,
    private val coordinator: PdmReleaseCoordinator,
    private val ecos: PdmEcoRepository,
    private val ecns: PdmEcnRepository,
    private val ecrs: PdmEcrRepository,
) {
    fun toReleaseItems(items: List<PdmEcoItem>): List<ReleaseItem> =
        items.map { ReleaseItem(it.entityType, it.entityId, it.fromRevisionId, it.toRevisionId) }

    private fun itemViews(scopeId: String, items: List<PdmEcoItem>): Map<String, List<EcoItemView>> {
        if (items.isEmpty()) return emptyMap()
        val releaseItems = toReleaseItems(items)
        val ids = releaseItems.flatMap { it.revisionIds }.toSet()
        val found = revisions.findAll(ids)
        val described = coordinator.describe(scopeId, releaseItems)
        return items.groupBy({ it.ecoId }) { item ->
            val to = found[item.toRevisionId] ?: throw PlmException.notFound("ECO 대상 개정을 찾을 수 없습니다.")
            val info = described[item.toRevisionId] ?: item.fromRevisionId?.let { described[it] }
            EcoItemView(
                entityType = item.entityType,
                entityId = item.entityId,
                number = item.releasedNumber ?: info?.number ?: item.entityId,
                name = item.releasedName ?: info?.name ?: item.entityType,
                usage = info?.usage,
                from = item.fromRevisionId?.let { found[it] }?.toRef(),
                to = to.toRef(),
            )
        }
    }

    /** 발행 시점의 번호와 이름을 대상에 고정한다. 문서 제목처럼 마스터에 있는 값이 나중에 바뀌어도 발행 기록은 그대로다. */
    fun pinLabels(scopeId: String, items: List<PdmEcoItem>) {
        val described = coordinator.describe(scopeId, toReleaseItems(items))
        items.forEach { item ->
            val info = described[item.toRevisionId] ?: throw PlmException.notFound("ECO 대상 개정을 찾을 수 없습니다.")
            item.releasedNumber = info.number
            item.releasedName = info.name
        }
    }

    fun ecoView(eco: PdmEco, items: List<PdmEcoItem>): EcoView = ecoViews(eco.scopeId, listOf(eco), items).single()

    /** @param items [found]의 대상 전부. ECO 안의 순서를 그대로 쓴다. */
    fun ecoViews(scopeId: String, found: List<PdmEco>, items: List<PdmEcoItem>): List<EcoView> {
        if (found.isEmpty()) return emptyList()
        val ids = found.map { it.id }
        val itemsByEco = itemViews(scopeId, items)
        val ecnIds = ecns.findAllByEcoIdIn(ids).associate { it.ecoId to it.id }
        val ecrIds = ecrs.findAllByEcoIdIn(ids).associate { it.ecoId to it.id }
        return found.map { eco ->
            EcoView(
                id = eco.id,
                number = eco.number,
                title = eco.title,
                reason = eco.reason,
                ownerId = eco.ownerId,
                status = eco.status,
                items = itemsByEco[eco.id].orEmpty(),
                lastApprovalId = eco.lastApprovalId,
                ecnId = ecnIds[eco.id],
                ecrId = ecrIds[eco.id],
            )
        }
    }

    /** @param items [found]가 발행한 ECO의 대상 전부. ECO 안의 순서를 그대로 쓴다. */
    fun ecnViews(scopeId: String, found: List<PdmEcn>, items: List<PdmEcoItem>): List<EcnView> {
        if (found.isEmpty()) return emptyList()
        val ecoNumbers = ecos.findAllById(found.map { it.ecoId }).associate { it.id to it.number }
        val itemsByEco = itemViews(scopeId, items)
        return found.map { ecn ->
            EcnView(
                id = ecn.id,
                number = ecn.number,
                ecoId = ecn.ecoId,
                ecoNumber = ecoNumbers[ecn.ecoId] ?: throw PlmException.notFound("ECO를 찾을 수 없습니다."),
                title = ecn.title,
                issuedBy = ecn.issuedBy,
                issuedAt = ecn.issuedAt,
                items = itemsByEco[ecn.ecoId].orEmpty(),
            )
        }
    }

    private fun RevisionView.toRef() = EcoRevisionRef(id, revisionLabel, iteration, lifecycleState)
}
