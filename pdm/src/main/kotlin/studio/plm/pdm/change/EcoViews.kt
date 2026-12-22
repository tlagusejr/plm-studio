package studio.plm.pdm.change

import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.EcnView
import studio.plm.pdm.api.EcoItemView
import studio.plm.pdm.api.EcoRevisionRef
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.shared.PdmReleaseCoordinator

/** ECO/ECN 응답 조립. 개정 상태는 core_revision의 현재 값이고 번호·이름은 릴리스 대상 SPI에서 얻는다. */
@Component
class EcoViews(
    private val revisions: RevisionService,
    private val coordinator: PdmReleaseCoordinator,
    private val ecns: PdmEcnRepository,
) {
    fun toReleaseItems(items: List<PdmEcoItem>): List<ReleaseItem> =
        items.map { ReleaseItem(it.entityType, it.entityId, it.fromRevisionId, it.toRevisionId) }

    fun items(scopeId: String, items: List<PdmEcoItem>): List<EcoItemView> {
        if (items.isEmpty()) return emptyList()
        val releaseItems = toReleaseItems(items)
        val ids = releaseItems.flatMap { listOfNotNull(it.fromRevisionId, it.toRevisionId) }.toSet()
        val found = revisions.findAll(ids)
        val described = coordinator.describe(scopeId, releaseItems)
        return items.map { item ->
            val to = found[item.toRevisionId] ?: throw PlmException.notFound("ECO 대상 개정을 찾을 수 없습니다.")
            val info = described[item.toRevisionId] ?: item.fromRevisionId?.let { described[it] }
            val from = item.fromRevisionId?.let { id ->
                found[id]?.let { EcoRevisionRef(it.id, it.revisionLabel, it.iteration, it.lifecycleState) }
            }
            EcoItemView(
                entityType = item.entityType,
                entityId = item.entityId,
                number = info?.number ?: item.entityId,
                name = info?.name ?: item.entityType,
                from = from,
                to = EcoRevisionRef(to.id, to.revisionLabel, to.iteration, to.lifecycleState),
            )
        }
    }

    fun ecoView(eco: PdmEco, items: List<PdmEcoItem>): EcoView = EcoView(
        id = eco.id,
        number = eco.number,
        title = eco.title,
        reason = eco.reason,
        ownerId = eco.ownerId,
        status = eco.status,
        items = items(eco.scopeId, items),
        lastApprovalId = eco.lastApprovalId,
        ecnId = ecns.findByEcoId(eco.id)?.id,
    )

    fun ecnView(ecn: PdmEcn, eco: PdmEco, items: List<PdmEcoItem>): EcnView = EcnView(
        id = ecn.id,
        number = ecn.number,
        ecoId = ecn.ecoId,
        ecoNumber = eco.number,
        title = ecn.title,
        issuedBy = ecn.issuedBy,
        issuedAt = ecn.issuedAt,
        items = items(ecn.scopeId, items),
    )

    fun targetRef(type: String, id: String) = PdmRefs.ref(type, id)
}
