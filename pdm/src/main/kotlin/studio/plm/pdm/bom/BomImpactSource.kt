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
        val (whereUsed, latest) = releasedWhereUsed(scopeId)
        val budget = WhereUsedBudget(steps = MAX_IMPACT_STEPS)
        return items.associate { item ->
            val revisionId = requireNotNull(item.fromRevisionId)
            val trace = whereUsed.trace(item.entityId, revisionId, budget)
            val superseded = trace.paths.asSequence().flatMap { it.steps }.map { it.bomRevisionId }.filter { it !in latest }.distinct().toList()
            revisionId to PartUsagePaths(trace.paths, trace.limitExceeded, superseded)
        }
    }

    /**
     * 각 EBOM의 최신 발행본과, 거기서부터 실제로 고정한 하위 BOM 개정만 담은 역조회. 최신 발행본의 ID와 함께 돌려준다.
     *
     * 과거 발행 개정은 어떤 최신 발행본의 구조 안에 있을 때만 들어가므로 모든 경로의 맨 위는 최신 발행본이다.
     */
    private fun releasedWhereUsed(scopeId: String): Pair<BomWhereUsed, Set<String>> {
        val ebom = boms.findAllByScopeId(scopeId).filter { it.usage == BomUsage.EBOM }.associateBy { it.id }
        val released = revisions.findLatestReleased(ModuleCodes.PDM, PdmRefs.BOM, ebom.keys).values.associateBy { it.id }
        val used = usedLines(scopeId, released.keys)
        val superseded = used.keys - released.keys
        val whereUsed = BomWhereUsed(
            lines = used.values.flatten(),
            bomRevisions = bomRevisions.findAllById(released.keys + superseded).associateBy { it.id },
            boms = ebom,
            parts = parts.findAllByScopeIdOrderByNumber(scopeId).associateBy { it.id },
            coreRevisions = if (superseded.isEmpty()) released else released + revisions.findAll(superseded),
        )
        return whereUsed to released.keys
    }

    /**
     * [latest]와 거기서 고정한 하위 개정을 끝까지 따라가며 모은 개정 ID → 라인.
     *
     * 대부분은 최신 발행본끼리만 이어지므로 [latest]의 라인만 읽는다. 과거 개정을 고정한 라인이 있을 때만 범위의 라인을 한 번 더 읽어
     * 메모리에서 따라간다. 단마다 읽지 않으므로 질의 수가 깊이에 따라 늘지 않는다.
     */
    private fun usedLines(scopeId: String, latest: Set<String>): Map<String, List<PdmBomLine>> {
        if (latest.isEmpty()) return emptyMap()
        val used = lines.findAllByBomRevisionIdIn(latest).groupByTo(mutableMapOf()) { it.bomRevisionId }
        val pending = ArrayDeque(used.values.asSequence().flatten().mapNotNull { it.childBomRevisionId }.filter { it !in latest }.toSet())
        if (pending.isEmpty()) return used
        val inScope = lines.findAllInScope(scopeId, BomUsage.EBOM).groupBy { it.bomRevisionId }
        while (pending.isNotEmpty()) {
            val revisionId = pending.removeLast()
            if (revisionId in latest || revisionId in used) continue
            val own = inScope[revisionId].orEmpty()
            used[revisionId] = own.toMutableList()
            own.mapNotNullTo(pending) { it.childBomRevisionId }
        }
        return used
    }

    override fun lineChanges(items: List<ReleaseItem>): Map<String, List<BomDiffEntry>> =
        service.lineChanges(items.map { requireNotNull(it.fromRevisionId) to it.toRevisionId })
}
