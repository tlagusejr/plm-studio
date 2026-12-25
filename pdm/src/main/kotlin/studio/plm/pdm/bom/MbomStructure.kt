package studio.plm.pdm.bom

import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.PdmRefs

/** MBOM 행이 가리키는 자품목과 하위로 고정한 BOM 개정. */
internal data class MbomChild(val partId: String, val bomRevisionId: String?)

/** MBOM에만 적용하는 구조 규칙. EBOM의 순환 검사와 발행 검사는 이 규칙과 MBOM 자료를 보지 않는다. */
internal class MbomStructure(
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val sources: PdmMbomSourceRepository,
    private val revisions: RevisionService,
) {
    /**
     * [children] 중 순환을 만드는 행의 번호.
     *
     * 두 가지를 본다. MBOM끼리는 EBOM과 같은 규칙으로 최신·발행 개정과 거기서 고정한 MBOM의 품목 연결을 본다. 고정한 하위 BOM은 용도와
     * 관계없이 실제로 고정한 개정만 따라 내려가며, 고정하지 않은 자품목은 펼치지 않는다. 그래서 같은 품목의 EBOM이 있다는 이유만으로는
     * 순환이 되지 않는다. 개정마다 한 번만 계산하고 별도 한도를 두지 않는다.
     *
     * [excludeRevisionId]는 [children]으로 바꾸려는 개정이다. 이 개정을 이미 고정한 상위 MBOM의 품목이 [children] 아래에 다시 나와도 순환이다.
     */
    fun cyclicChildren(scopeId: String, rootPartId: String, children: List<MbomChild>, excludeRevisionId: String? = null): List<Int> {
        val excluded = setOfNotNull(excludeRevisionId)
        val current = revisions.findLatestOrReleasedIds(ModuleCodes.PDM, PdmRefs.BOM, boms.findIdsByScopeId(scopeId, BomUsage.MBOM)) - excluded
        val pinned = children.mapNotNullTo(mutableSetOf()) { it.bomRevisionId }
        val mbomEdges = closure(scopeId, current + onlyMboms(pinned), excluded, BomUsage.MBOM)
        val amongMboms = BomPinnedCycles(mbomEdges, current)
        val aboveRoot = partsAbove(rootPartId, mbomEdges)
        // 저장하려는 행을 행마다 개정 하나로 놓고, 그 개정 아래에서 루트나 다른 품목이 되풀이되는지 본다.
        val proposed = children.mapIndexed { index, child -> BomEdge("proposed-$index", rootPartId, child.partId, child.bomRevisionId) }
        val pinnedEdges = closure(scopeId, pinned, emptySet())
        val alongPins = BomPinnedCycles(pinnedEdges + proposed, currentRevisionIds = emptySet())
        val backToParent = revisionsReaching(excludeRevisionId?.let { partsPinning(it, mbomEdges) }.orEmpty(), pinnedEdges)
        return children.indices.filter { index ->
            val child = children[index]
            child.partId in aboveRoot || child.bomRevisionId in backToParent ||
                alongPins.existsBelow(rootPartId, proposed[index].bomRevisionId) ||
                (child.bomRevisionId != null && amongMboms.existsBelow(child.partId, child.bomRevisionId))
        }
    }

    /** [partId]와, 연결을 거슬러 닿는 모든 상위 품목. */
    private fun partsAbove(partId: String, edges: List<BomEdge>): Set<String> {
        val up = edges.groupBy({ it.childPartId }, { it.rootPartId })
        val found = mutableSetOf(partId)
        val pending = ArrayDeque(found)
        while (pending.isNotEmpty()) up[pending.removeLast()].orEmpty().filterTo(pending, found::add)
        return found
    }

    /** [revisionId]를 직접이나 하위를 거쳐 고정한 개정들의 루트 품목. */
    private fun partsPinning(revisionId: String, edges: List<BomEdge>): Set<String> {
        val up = edges.filter { it.childBomRevisionId != null }.groupBy { it.childBomRevisionId }
        val parts = mutableSetOf<String>()
        val visited = mutableSetOf(revisionId)
        val pending = ArrayDeque(visited)
        while (pending.isNotEmpty()) {
            up[pending.removeLast()].orEmpty().forEach { edge ->
                parts += edge.rootPartId
                if (visited.add(edge.bomRevisionId)) pending += edge.bomRevisionId
            }
        }
        return parts
    }

    /** 고정한 개정만 따라 내려가면 [partIds] 가운데 하나가 나오는 개정. */
    private fun revisionsReaching(partIds: Set<String>, edges: List<BomEdge>): Set<String> {
        if (partIds.isEmpty()) return emptySet()
        val up = edges.filter { it.childBomRevisionId != null }.groupBy({ it.childBomRevisionId!! }, { it.bomRevisionId })
        val found = edges.filter { it.childPartId in partIds }.mapTo(mutableSetOf()) { it.bomRevisionId }
        val pending = ArrayDeque(found)
        while (pending.isNotEmpty()) up[pending.removeLast()].orEmpty().filterTo(pending, found::add)
        return found
    }

    /** MBOM이 하위로 고정할 수 없는, 아직 발행되지 않은 EBOM 개정. */
    fun unreleasedEboms(revisionIds: Set<String>): List<String> {
        val cores = revisions.findAll(revisionIds)
        val open = revisionIds.filterTo(mutableSetOf()) { cores[it]?.lifecycleState != LifecycleState.RELEASED }
        return usagesOf(open).filterValues { it == BomUsage.EBOM }.keys.sorted()
    }

    /** 상신·최종 승인 때 MBOM에만 더하는 조건. 하위 개정의 발행 여부는 EBOM과 함께 [BomReleaseTarget]이 본다. */
    fun releaseViolations(bom: PdmBomView, row: PdmBomRevision, rows: List<PdmBomLine>, plannedRevisionIds: Set<String>): List<Violation> = buildList {
        val sourceRow = sources.findById(row.id).orElse(null)?.let { bomRevisions.findById(it.ebomRevisionId).orElse(null) }
        val source = sourceRow?.let { boms.findByIdAndScopeId(it.bomId, bom.scopeId) }
        when {
            sourceRow == null || source == null -> add(violation(ViolationCode.REFERENCE_NOT_FOUND, "MBOM의 원본 EBOM 개정을 찾을 수 없습니다.", bom.id))
            source.usage != BomUsage.EBOM || source.rootPartId != bom.rootPartId ->
                add(violation(ViolationCode.COMPONENT_MISMATCH, "MBOM의 원본은 같은 루트 품목의 EBOM이어야 합니다.", bom.id))
            revisions.find(sourceRow.id)?.lifecycleState != LifecycleState.RELEASED ->
                add(violation(ViolationCode.COMPONENT_NOT_RELEASED, "MBOM의 원본 EBOM 개정이 발행되지 않았습니다.", bom.id))
        }
        // 같은 ECO에서 함께 발행하는 것으로는 부족하다. 발행 예정이 아닌 개정은 공통 검사가 이미 보고한다.
        unreleasedEboms(rows.mapNotNull { it.childBomRevisionId }.toSet() intersect plannedRevisionIds).forEach {
            add(violation(ViolationCode.COMPONENT_NOT_RELEASED, "MBOM의 하위로는 이미 발행된 EBOM 개정만 고정할 수 있습니다.", it))
        }
        val children = rows.map { MbomChild(it.childPartId, it.childBomRevisionId) }
        cyclicChildren(bom.scopeId, bom.rootPartId, children, excludeRevisionId = row.id).forEach {
            add(violation(ViolationCode.COMPONENT_CYCLE, "MBOM에 품목 순환이 있습니다.", children[it].partId))
        }
    }

    private fun onlyMboms(revisionIds: Set<String>): Set<String> = usagesOf(revisionIds).filterValues { it == BomUsage.MBOM }.keys

    /**
     * [start]와 거기서 고정한 하위 개정의 모든 연결. [usage]가 있으면 해당 용도의 개정만 따라간다.
     *
     * 첫 단계에서 [start]의 연결을 한 번에 읽고, 아직 보지 않은 하위 개정이 남았을 때만 [scopeId] 범위의 연결을
     * 한 번 더 읽어 메모리에서 탐색한다. 단마다 DB를 치지 않으므로 질의 수가 깊이에 따라 늘지 않는다.
     */
    private fun closure(scopeId: String, start: Set<String>, skip: Set<String>, usage: BomUsage? = null): List<BomEdge> {
        val visited = skip.toMutableSet()
        val initial = start.filterTo(mutableSetOf()) { visited.add(it) }
        if (initial.isEmpty()) return emptyList()
        val loaded = lines.findEdges(initial).toMutableList()
        val firstNext = loaded.mapNotNullTo(mutableSetOf()) { edge -> edge.childBomRevisionId?.takeIf { it !in visited } }
        val next = if (usage == null || firstNext.isEmpty()) firstNext else usagesOf(firstNext).filterValues { it == usage }.keys
        if (next.isEmpty()) return loaded
        val byRevision = (if (usage == null) lines.findEdgesInScope(scopeId) else lines.findEdgesInScopeByUsage(scopeId, usage))
            .groupBy { it.bomRevisionId }
        val pending = ArrayDeque<String>()
        next.filterTo(pending, visited::add)
        while (pending.isNotEmpty()) {
            val own = byRevision[pending.removeLast()].orEmpty()
            loaded += own
            own.mapNotNull { it.childBomRevisionId }.filterTo(pending, visited::add)
        }
        return loaded
    }

    private fun usagesOf(revisionIds: Set<String>): Map<String, BomUsage> {
        if (revisionIds.isEmpty()) return emptyMap()
        val bomIds = bomRevisions.findAllById(revisionIds).associate { it.id to it.bomId }
        val usages = boms.findAllById(bomIds.values.toSet()).associate { it.id to it.usage }
        return bomIds.mapNotNull { (revisionId, bomId) -> usages[bomId]?.let { revisionId to it } }.toMap()
    }

    private fun violation(code: ViolationCode, message: String, entityId: String) = Violation(code, message, "items", entityId)
}
