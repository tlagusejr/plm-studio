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
     * 두 가지를 본다. MBOM끼리는 EBOM과 같이 최신·발행 개정과 그 개정이 고정한 MBOM의 품목 연결로 본다. 고정한 하위 BOM은 용도와
     * 관계없이 실제로 고정한 개정만 따라 내려가며, 고정하지 않은 자품목은 펼치지 않는다. 그래서 같은 품목의 EBOM이 있다는 이유만으로는
     * 순환이 되지 않는다. 개정마다 한 번만 계산하고 별도 한도를 두지 않는다.
     */
    fun cyclicChildren(scopeId: String, rootPartId: String, children: List<MbomChild>, excludeRevisionId: String? = null): List<Int> {
        val mbomEdges = mbomEdges(scopeId, children.mapNotNull { it.bomRevisionId }, excludeRevisionId)
        val below = mbomEdges.groupBy({ it.rootPartId }, { it.childPartId })
        val pinnedEdges = pinnedEdges(children.mapNotNull { it.bomRevisionId })
        // 저장하려는 행을 행마다 개정 하나로 놓고, 그 개정 아래에서 루트나 다른 품목이 되풀이되는지 본다.
        val proposed = children.mapIndexed { index, child -> BomEdge("proposed-$index", rootPartId, child.partId, child.bomRevisionId) }
        val pinnedCycles = BomPinnedCycles(pinnedEdges + proposed, currentRevisionIds = emptySet())
        val seen = mutableSetOf<String>()
        fun reachesRoot(partId: String): Boolean {
            val stack = ArrayDeque(listOf(partId))
            val visited = mutableSetOf<String>()
            while (stack.isNotEmpty()) {
                val next = stack.removeLast()
                if (next == rootPartId) return true
                if (next !in seen && visited.add(next)) stack.addAll(below[next].orEmpty())
            }
            // 루트에 닿지 않는 품목은 다음 행에서 다시 펼치지 않는다.
            seen += visited
            return false
        }
        return children.indices.filter { reachesRoot(children[it].partId) || pinnedCycles.existsBelow(rootPartId, proposed[it].bomRevisionId) }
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

    /** 최신·발행 MBOM 개정, 저장하려는 행이 고정한 MBOM 개정, 그리고 여기서 다시 고정한 MBOM 개정의 연결. */
    private fun mbomEdges(scopeId: String, pinnedRevisionIds: List<String>, excludeRevisionId: String?): List<BomEdge> {
        val current = revisions.findLatestOrReleasedIds(ModuleCodes.PDM, PdmRefs.BOM, boms.findIdsByScopeId(scopeId, BomUsage.MBOM))
        return closure(current + onlyMboms(pinnedRevisionIds.toSet()), setOfNotNull(excludeRevisionId), ::onlyMboms)
    }

    private fun onlyMboms(revisionIds: Set<String>): Set<String> = usagesOf(revisionIds).filterValues { it == BomUsage.MBOM }.keys

    private fun pinnedEdges(revisionIds: Collection<String>): List<BomEdge> = closure(revisionIds.toSet(), emptySet()) { it }

    private fun closure(start: Set<String>, skip: Set<String>, follow: (Set<String>) -> Set<String>): List<BomEdge> {
        val visited = skip.toMutableSet()
        val loaded = mutableListOf<BomEdge>()
        var pending = start
        while (true) {
            pending = pending.filterTo(mutableSetOf()) { visited.add(it) }
            if (pending.isEmpty()) return loaded
            val edges = lines.findEdges(pending)
            loaded += edges
            val pinned = edges.mapNotNullTo(mutableSetOf()) { edge -> edge.childBomRevisionId?.takeIf { it !in visited } }
            pending = if (pinned.isEmpty()) pinned else follow(pinned)
        }
    }

    private fun usagesOf(revisionIds: Set<String>): Map<String, BomUsage> {
        if (revisionIds.isEmpty()) return emptyMap()
        val bomIds = bomRevisions.findAllById(revisionIds).associate { it.id to it.bomId }
        val usages = boms.findAllById(bomIds.values.toSet()).associate { it.id to it.usage }
        return bomIds.mapNotNull { (revisionId, bomId) -> usages[bomId]?.let { revisionId to it } }.toMap()
    }

    private fun violation(code: ViolationCode, message: String, entityId: String) = Violation(code, message, "items", entityId)
}
