package studio.plm.pdm.change

import org.springframework.stereotype.Component
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.pdm.api.EcnView
import studio.plm.pdm.api.EcoCancellationView
import studio.plm.pdm.api.EcoItemView
import studio.plm.pdm.api.EcoRevisionRef
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import studio.plm.pdm.shared.EcoCancellations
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
    private val cancellations: EcoCancellations,
) {
    fun toReleaseItems(items: List<PdmEcoItem>): List<ReleaseItem> =
        items.map { ReleaseItem(it.entityType, it.entityId, it.fromRevisionId, it.toRevisionId) }

    /** 대상이 고정한 개정의 현재 core 값과 릴리스 대상 SPI의 표시 정보. */
    private inner class Targets(scopeId: String, items: List<PdmEcoItem>) {
        private val releaseItems = toReleaseItems(items)
        val found: Map<String, RevisionView> = revisions.findAll(releaseItems.flatMap { it.revisionIds }.toSet())
        val described: Map<String, ReleaseRevisionInfo> = coordinator.describe(scopeId, releaseItems)

        // Issued ECO and ECN items require both the scoped entity and its matching, released core owner.
        // Never turn a broken stored predecessor into a first release or serve a partial notice.
        fun isIssued(items: List<PdmEcoItem>): Boolean = items.isNotEmpty() && items.all { item ->
            val from = item.fromRevisionId
            matches(item, item.toRevisionId) && (from == null || matches(item, from))
        }

        private fun matches(item: PdmEcoItem, id: String): Boolean {
            val info = described[id] ?: return false
            val core = found[id] ?: return false
            return info.entityType == item.entityType && info.entityId == item.entityId && info.revisionId == id &&
                core.ownerRef.withoutRevision() == PdmRefs.ref(item.entityType, item.entityId) &&
                core.lifecycleState == LifecycleState.RELEASED
        }
    }

    /** 같은 범위에 있고 ID가 표준 표기인 ECN. ECO ID → ECN ID. */
    private fun findNotices(scopeId: String, issued: Set<String>): Map<String, String> =
        if (issued.isEmpty()) {
            emptyMap()
        } else {
            ecns.findAllByEcoIdIn(issued)
                .filter { it.scopeId == scopeId && EntityIds.isCanonical(it.id) }
                .associate { it.ecoId to it.id }
        }

    /**
     * 발행된 ECO 가운데 근거가 온전해 보여 줄 수 있는 것. [ecoViews]가 발행 ECO를 남기는 조건과 같은 함수로 판단한다.
     *
     * @param issued 이 범위의 발행된 ECO
     * @param items [issued]의 대상 전부
     */
    fun visibleIssued(scopeId: String, issued: Set<String>, items: List<PdmEcoItem>): Set<String> {
        if (issued.isEmpty()) return emptySet()
        val noticed = findNotices(scopeId, issued).keys
        val itemsByEco = items.filter { it.ecoId in noticed }.groupBy { it.ecoId }
        if (itemsByEco.isEmpty()) return emptySet()
        val targets = Targets(scopeId, itemsByEco.values.flatten())
        return itemsByEco.filterValues(targets::isIssued).keys
    }

    private fun itemViews(scopeId: String, items: List<PdmEcoItem>, issued: Set<String>): Map<String, List<EcoItemView>> {
        if (items.isEmpty()) return emptyMap()
        val targets = Targets(scopeId, items)
        val found = targets.found
        val described = targets.described
        val valid = if (issued.isNotEmpty()) {
            items.groupBy { it.ecoId }.filter { (ecoId, ecoItems) -> ecoId !in issued || targets.isIssued(ecoItems) }.values.flatten()
        } else items
        return valid.groupBy({ it.ecoId }) { item ->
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
                fileAttached = if (item.entityType == PdmRefs.DOCUMENT) to.file != null else null,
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

    fun ecoView(eco: PdmEco, items: List<PdmEcoItem>): EcoView = ecoViews(eco.scopeId, listOf(eco), items).singleOrNull()
        ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")

    /** @param items [found]의 대상 전부. ECO 안의 순서를 그대로 쓴다. */
    fun ecoViews(scopeId: String, found: List<PdmEco>, items: List<PdmEcoItem>): List<EcoView> {
        if (found.isEmpty()) return emptyList()
        val ids = found.map { it.id }
        val issued = found.filter { it.status == EcoStatus.RELEASED }.map { it.id }.toSet()
        val itemsByEco = itemViews(scopeId, items, issued)
        val ecnIds = findNotices(scopeId, issued)
        val ecrIds = ecrs.findAllByEcoIdIn(ids).associate { it.ecoId to it.id }
        val cancelled = cancellations.findAll(found.filter { it.status == EcoStatus.CANCELLED }.map { it.id })
        return found.mapNotNull { eco ->
            if (eco.id in issued && (eco.id !in itemsByEco || eco.id !in ecnIds)) return@mapNotNull null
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
                ecrId = ecrIds[eco.id] ?: cancelled[eco.id]?.ecrId,
                cancellation = cancelled[eco.id]?.let { EcoCancellationView(it.reason, it.cancelledBy, it.cancelledAt) },
            )
        }
    }

    /** @param items [found]가 발행한 ECO의 대상 전부. ECO 안의 순서를 그대로 쓴다. */
    fun ecnViews(scopeId: String, found: List<PdmEcn>, items: List<PdmEcoItem>): List<EcnView> {
        if (found.isEmpty()) return emptyList()
        val ids = found.map { it.ecoId }.filter(EntityIds::isCanonical)
        val ecoNumbers = ecos.findAllById(ids)
            .filter { it.scopeId == scopeId && it.status == EcoStatus.RELEASED }
            .associate { it.id to it.number }
        val itemsByEco = itemViews(scopeId, items.filter { it.ecoId in ecoNumbers }, issued = ecoNumbers.keys)
        return found.mapNotNull { ecn ->
            val targets = itemsByEco[ecn.ecoId] ?: return@mapNotNull null
            EcnView(
                id = ecn.id,
                number = ecn.number,
                ecoId = ecn.ecoId,
                ecoNumber = ecoNumbers.getValue(ecn.ecoId),
                title = ecn.title,
                issuedBy = ecn.issuedBy,
                issuedAt = ecn.issuedAt,
                items = targets,
            )
        }
    }

    private fun RevisionView.toRef() = EcoRevisionRef(id, revisionLabel, iteration, lifecycleState)
}
