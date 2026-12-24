package studio.plm.pdm.bom

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.BomDiffEntry
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.PartUsagePaths
import studio.plm.pdm.api.PdmBomImpactSource
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.part.PdmPartRepository

/** ECO 하나의 영향 응답에 담는 경로 단계의 합계 상한. 깊은 구조에서 경로마다 같은 단계를 되풀이해 응답이 커지는 것을 막는다. */
internal const val MAX_IMPACT_STEPS = 20_000

@Component
class BomImpactSource(
    private val service: BomService,
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val parts: PdmPartRepository,
    private val revisions: RevisionService,
) : PdmBomImpactSource {
    override fun usagesOfReleased(scopeId: String, items: List<ReleaseItem>): Map<String, PartUsagePaths> {
        if (items.isEmpty()) return emptyMap()
        val whereUsed = releasedWhereUsed(scopeId)
        val budget = WhereUsedBudget(steps = MAX_IMPACT_STEPS)
        return items.associate { item ->
            val revisionId = requireNotNull(item.fromRevisionId)
            val trace = whereUsed.trace(item.entityId, revisionId, budget)
            revisionId to PartUsagePaths(trace.paths, trace.limitExceeded)
        }
    }

    /** 각 EBOM의 가장 나중에 발행된 개정만 담은 역조회. 과거 발행 개정을 고정한 상위는 그 자리에서 경로가 끊긴다. */
    private fun releasedWhereUsed(scopeId: String): BomWhereUsed {
        val ebom = boms.findAllByScopeId(scopeId).filter { it.usage == BomUsage.EBOM }.associateBy { it.id }
        val released = revisions.findLatestReleased(ModuleCodes.PDM, PdmRefs.BOM, ebom.keys).values.associateBy { it.id }
        return BomWhereUsed(
            lines = if (released.isEmpty()) emptyList() else lines.findAllByBomRevisionIdIn(released.keys),
            bomRevisions = bomRevisions.findAllById(released.keys).associateBy { it.id },
            boms = ebom,
            parts = parts.findAllByScopeIdOrderByNumber(scopeId).associateBy { it.id },
            coreRevisions = released,
        )
    }

    override fun lineChanges(items: List<ReleaseItem>): Map<String, List<BomDiffEntry>> =
        service.lineChanges(items.map { requireNotNull(it.fromRevisionId) to it.toRevisionId })
}
