package studio.plm.pdm.change

import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.EcoRevisionRef
import studio.plm.pdm.api.EcrItemView
import studio.plm.pdm.api.EcrView
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.shared.PdmReleaseCoordinator

/** ECR 응답 조립. 번호·이름은 릴리스 대상 SPI, 개정 상태와 연결 ECO 상태는 현재 값이다. */
@Component
class EcrViews(
    private val revisions: RevisionService,
    private val coordinator: PdmReleaseCoordinator,
    private val ecos: PdmEcoRepository,
) {
    fun ecrView(ecr: PdmEcr, items: List<PdmEcrItem>): EcrView {
        val eco = ecr.ecoId?.let { ecos.findById(it).orElseThrow { PlmException.notFound("ECO를 찾을 수 없습니다.") } }
        return EcrView(
            id = ecr.id,
            number = ecr.number,
            title = ecr.title,
            reason = ecr.reason,
            ownerId = ecr.ownerId,
            status = ecr.status,
            draftRevision = ecr.draftRevision,
            items = items(ecr.scopeId, items),
            lastApprovalId = ecr.lastApprovalId,
            ecoId = eco?.id,
            ecoNumber = eco?.number,
            ecoStatus = eco?.status,
        )
    }

    private fun items(scopeId: String, items: List<PdmEcrItem>): List<EcrItemView> {
        if (items.isEmpty()) return emptyList()
        val found = revisions.findAll(items.map { it.revisionId }.toSet())
        val described = coordinator.describe(scopeId, items.map { ReleaseItem(it.entityType, it.entityId, null, it.revisionId) })
        return items.map { item ->
            val revision = found[item.revisionId] ?: throw PlmException.notFound("ECR 대상 개정을 찾을 수 없습니다.")
            val info = described[item.revisionId]
            EcrItemView(
                entityType = item.entityType,
                entityId = item.entityId,
                number = info?.number ?: item.entityId,
                name = info?.name ?: item.entityType,
                revision = EcoRevisionRef(revision.id, revision.revisionLabel, revision.iteration, revision.lifecycleState),
            )
        }
    }
}
