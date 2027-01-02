package studio.plm.pdm.bom

import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.Repository
import org.springframework.stereotype.Component
import studio.plm.core.revision.LifecycleState
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.EcnSourceHistory
import studio.plm.pdm.api.EcnSourceReader
import studio.plm.pdm.api.EcnSourceSide
import studio.plm.pdm.api.EcoRevisionRef
import studio.plm.pdm.api.IssuedBomTarget
import studio.plm.pdm.api.MbomSourceView

data class IssuedBomRevision(
    val bomId: String,
    val rootId: String,
    val revisionId: String,
    val label: String,
    val iteration: Int,
    val number: String,
    val name: String,
)

interface IssuedBomLookup : Repository<PdmBomView, String> {
    fun findAllByScopeIdAndUsageAndIdIn(scopeId: String, usage: BomUsage, ids: Collection<String>): List<PdmBomView>

    /** Require the exact released BOM and the root part revision it pinned, even for legacy labels. */
    @Query(
        """
        select new studio.plm.pdm.bom.IssuedBomRevision(b.id, p.id, r.id, r.revisionLabel, r.iteration, p.number, a.name)
        from PdmBomView b, PdmBomRevision v, CoreRevision r, PdmPart p, PdmPartRevision a, CoreRevision root
        where b.scopeId = :scopeId and b.usage = :usage and v.bomId = b.id and v.id in :ids
          and r.id = v.id and r.ownerModule = 'PDM' and r.ownerType = 'BOM' and r.ownerId = b.id
          and r.lifecycleState = studio.plm.core.revision.LifecycleState.RELEASED
          and p.scopeId = :scopeId and p.id = b.rootPartId and v.rootPartId = p.id
          and a.id = v.rootPartRevisionId and a.partId = p.id
          and root.id = a.id and root.ownerModule = 'PDM' and root.ownerType = 'PART' and root.ownerId = p.id
          and root.lifecycleState = studio.plm.core.revision.LifecycleState.RELEASED
        """,
    )
    fun released(scopeId: String, usage: BomUsage, ids: Collection<String>): List<IssuedBomRevision>
}

@Component
class IssuedMbomSources(
    private val lookup: IssuedBomLookup,
    private val revisions: PdmBomRevisionRepository,
    private val sources: PdmMbomSourceRepository,
) : EcnSourceReader {
    override fun history(scopeId: String, targets: List<IssuedBomTarget>): List<EcnSourceHistory> {
        if (targets.isEmpty()) return emptyList()
        val masters = lookup.findAllByScopeIdAndUsageAndIdIn(scopeId, BomUsage.MBOM, targets.map { it.bomId }).associateBy { it.id }
        val issued = targets.filter { it.bomId in masters }
        if (issued.isEmpty()) return emptyList()
        val ids = issued.flatMap { listOfNotNull(it.fromRevisionId, it.toRevisionId) }.toSet()
        val manufacturing = lookup.released(scopeId, BomUsage.MBOM, ids).associateBy { it.revisionId }
        val views = resolve(scopeId, manufacturing.mapValues { it.value.rootId })

        fun side(row: IssuedBomRevision) = EcnSourceSide(
            EcoRevisionRef(row.revisionId, row.label, row.iteration, LifecycleState.RELEASED),
            views[row.revisionId],
        )

        return issued.map { target ->
            val before = target.fromRevisionId?.let(manufacturing::get)?.takeIf { it.bomId == target.bomId }
            val after = manufacturing[target.toRevisionId]?.takeIf { it.bomId == target.bomId }
            EcnSourceHistory(
                mbomId = target.bomId,
                number = target.releasedNumber ?: after?.number,
                name = target.releasedName ?: after?.name,
                firstRelease = target.fromRevisionId == null,
                before = before?.let(::side),
                after = after?.let(::side),
            )
        }
    }

    // Working MBOM revisions are eligible too. Only the pinned design and its root must be released.
    fun sourceViews(scopeId: String, revisionIds: Collection<String>): Map<String, MbomSourceView> {
        if (revisionIds.isEmpty()) return emptyMap()
        val rows = revisions.findAllInScopeByIds(scopeId, revisionIds)
        if (rows.isEmpty()) return emptyMap()
        val masters = lookup.findAllByScopeIdAndUsageAndIdIn(scopeId, BomUsage.MBOM, rows.map { it.bomId }.toSet())
            .associateBy { it.id }
        return resolve(scopeId, rows.filter { masters[it.bomId]?.rootPartId == it.rootPartId }.associate { it.id to it.rootPartId })
    }

    internal fun sourceView(scopeId: String, revisionId: String): MbomSourceView? =
        sourceViews(scopeId, listOf(revisionId))[revisionId]

    fun releasedDesign(scopeId: String, bomId: String, revisionId: String): MbomSourceView? =
        lookup.released(scopeId, BomUsage.EBOM, listOf(revisionId))
            .singleOrNull { it.bomId == bomId && it.revisionId == revisionId }
            ?.asSource()

    private fun IssuedBomRevision.asSource() = MbomSourceView(bomId, revisionId, label, iteration)

    private fun resolve(scopeId: String, roots: Map<String, String>): Map<String, MbomSourceView> {
        if (roots.isEmpty()) return emptyMap()
        val pins = sources.findAllById(roots.keys)
        if (pins.isEmpty()) return emptyMap()
        val engineering = lookup.released(scopeId, BomUsage.EBOM, pins.map { it.ebomRevisionId }.toSet())
            .associateBy { it.revisionId }
        return pins.mapNotNull { pin ->
            val row = engineering[pin.ebomRevisionId] ?: return@mapNotNull null
            if (row.rootId != roots[pin.mbomRevisionId]) return@mapNotNull null
            pin.mbomRevisionId to row.asSource()
        }.toMap()
    }
}
