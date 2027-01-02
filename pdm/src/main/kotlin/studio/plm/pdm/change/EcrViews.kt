package studio.plm.pdm.change

import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.EcoRevisionRef
import studio.plm.pdm.api.EcrCancelledEco
import studio.plm.pdm.api.EcrItemView
import studio.plm.pdm.api.EcrView
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.shared.EcoCancellations
import studio.plm.pdm.shared.PdmReleaseCoordinator

/**
 * ECR 응답 조립. 번호·이름은 릴리스 대상 SPI, 개정 상태와 연결 ECO 상태는 현재 값이다.
 *
 * 한 건도 목록과 같은 함수로 만든다. 필요한 값을 한꺼번에 읽으므로 질의 수는 건수에 따라 늘지 않는다.
 */
@Component
class EcrViews(
    private val revisions: RevisionService,
    private val coordinator: PdmReleaseCoordinator,
    private val ecos: PdmEcoRepository,
    private val cancellations: EcoCancellations,
) {
    fun ecrView(ecr: PdmEcr, items: List<PdmEcrItem>): EcrView = ecrViews(ecr.scopeId, listOf(ecr), items).single()

    /** @param items [found]의 대상 전부. ECR 안의 순서를 그대로 쓴다. */
    fun ecrViews(scopeId: String, found: List<PdmEcr>, items: List<PdmEcrItem>): List<EcrView> {
        if (found.isEmpty()) return emptyList()
        val itemsByEcr = itemViews(scopeId, items)
        val ecosById = ecos.findAllById(found.mapNotNull { it.ecoId }).associateBy { it.id }
        val cancelled = cancellations.findAllByEcr(found.map { it.id })
        return found.map { ecr ->
            val eco = ecr.ecoId?.let { ecosById[it] ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.") }
            EcrView(
                id = ecr.id,
                number = ecr.number,
                title = ecr.title,
                reason = ecr.reason,
                ownerId = ecr.ownerId,
                status = ecr.status,
                draftRevision = ecr.draftRevision,
                items = itemsByEcr[ecr.id].orEmpty(),
                lastApprovalId = ecr.lastApprovalId,
                ecoId = eco?.id,
                ecoNumber = eco?.number,
                ecoStatus = eco?.status,
                cancelledEcos = cancelled[ecr.id].orEmpty().map { EcrCancelledEco(it.ecoId, it.ecoNumber, it.cancelledAt) },
            )
        }
    }

    private fun itemViews(scopeId: String, items: List<PdmEcrItem>): Map<String, List<EcrItemView>> {
        if (items.isEmpty()) return emptyMap()
        val found = revisions.findAll(items.map { it.revisionId }.toSet())
        val described = coordinator.describe(scopeId, items.map { ReleaseItem(it.entityType, it.entityId, null, it.revisionId) })
        return items.groupBy({ it.ecrId }) { item ->
            val revision = found[item.revisionId] ?: throw PlmException.notFound("ECR 대상 개정을 찾을 수 없습니다.")
            val info = described[item.revisionId]
            EcrItemView(
                entityType = item.entityType,
                entityId = item.entityId,
                number = info?.number ?: item.entityId,
                name = info?.name ?: item.entityType,
                usage = info?.usage,
                revision = EcoRevisionRef(revision.id, revision.revisionLabel, revision.iteration, revision.lifecycleState),
            )
        }
    }
}
