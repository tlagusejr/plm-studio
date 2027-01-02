package studio.plm.pdm.bom

import studio.plm.pdm.api.MbomLineMapping

internal data class SourceSwitchPlan(
    val baseId: String,
    val sourceId: String,
    val targetId: String,
    val kept: List<MbomLineMapping>,
    val lost: Int,
)

/** Only direct rows from the two validated revisions of one EBOM participate. */
internal fun planSourceSwitch(
    baseId: String,
    sourceId: String,
    targetId: String,
    links: List<MbomLineMapping>,
    rows: List<PdmBomLine>,
): SourceSwitchPlan {
    fun index(id: String) = rows.filter { it.bomRevisionId == id }.groupBy { it.lineKey }
    val before = index(sourceId)
    val after = index(targetId)
    val kept = links.filter { link ->
        val old = before[link.sourceLineKey]?.singleOrNull() ?: return@filter false
        val next = after[link.sourceLineKey]?.singleOrNull() ?: return@filter false
        old.childPartId == next.childPartId &&
            old.childPartRevisionId == next.childPartRevisionId &&
            old.childBomRevisionId == next.childBomRevisionId
    }
    return SourceSwitchPlan(baseId, sourceId, targetId, kept, links.size - kept.size)
}
