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

/** ECO/ECN 응답 조립. 개정 상태는 core_revision의 현재 값이다. 번호·이름은 발행 때 고정한 값, 없으면 릴리스 대상 SPI의 값이다. */
@Component
class EcoViews(
    private val revisions: RevisionService,
    private val coordinator: PdmReleaseCoordinator,
    private val ecns: PdmEcnRepository,
    private val ecrs: PdmEcrRepository,
) {
    fun toReleaseItems(items: List<PdmEcoItem>): List<ReleaseItem> =
        items.map { ReleaseItem(it.entityType, it.entityId, it.fromRevisionId, it.toRevisionId) }

    fun items(scopeId: String, items: List<PdmEcoItem>): List<EcoItemView> {
        if (items.isEmpty()) return emptyList()
        val releaseItems = toReleaseItems(items)
        val ids = releaseItems.flatMap { it.revisionIds }.toSet()
        val found = revisions.findAll(ids)
        val described = coordinator.describe(scopeId, releaseItems)
        return items.map { item ->
            val to = found[item.toRevisionId] ?: throw PlmException.notFound("ECO 대상 개정을 찾을 수 없습니다.")
            val info = described[item.toRevisionId] ?: item.fromRevisionId?.let { described[it] }
            EcoItemView(
                entityType = item.entityType,
                entityId = item.entityId,
                number = item.releasedNumber ?: info?.number ?: item.entityId,
                name = item.releasedName ?: info?.name ?: item.entityType,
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
        ecrId = ecrs.findByEcoId(eco.id)?.id,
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

    private fun RevisionView.toRef() = EcoRevisionRef(id, revisionLabel, iteration, lifecycleState)
}
