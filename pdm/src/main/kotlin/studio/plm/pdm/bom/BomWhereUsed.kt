package studio.plm.pdm.bom

import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionView
import studio.plm.pdm.api.PdmQuantity
import studio.plm.pdm.api.WhereUsedPath
import studio.plm.pdm.api.WhereUsedStep
import studio.plm.pdm.part.PdmPart

/**
 * 품목 역조회의 경로 전개. 호출자가 범위 하나의 BOM 자료를 모두 읽어 넘기며 여기서는 DB를 읽지 않는다.
 *
 * 직접 사용한 라인에서 시작해 그 BOM 개정을 하위로 고정한 라인을 따라 최상위까지 올라간다.
 */
internal class BomWhereUsed(
    private val lines: List<PdmBomLine>,
    private val bomRevisions: Map<String, PdmBomRevision>,
    private val boms: Map<String, PdmBomView>,
    private val parts: Map<String, PdmPart>,
    private val coreRevisions: Map<String, RevisionView>,
) {
    private val upstream = lines.filter { it.childBomRevisionId != null }.groupBy { it.childBomRevisionId!! }

    fun pathsOf(partId: String, partRevisionId: String): List<WhereUsedPath> {
        val traversal = Traversal()
        sorted(lines.filter { it.childPartId == partId && it.childPartRevisionId == partRevisionId })
            .forEach { line -> traversal.visit(line, emptySet()) }
        return traversal.result
    }

    private inner class Traversal {
        val result = mutableListOf<WhereUsedPath>()
        private val current = ArrayList<WhereUsedStep>()
        private var expanded = 0

        fun visit(line: PdmBomLine, visited: Set<String>) {
            val currentStep = step(line) ?: return
            expanded++
            if (expanded > MAX_BOM_NODES) {
                throw PlmException.invalidInput(
                    ViolationCode.OUT_OF_RANGE,
                    "where-used",
                    "BOM 역조회 전개 항목이 ${MAX_BOM_NODES}개를 넘을 수 없습니다.",
                )
            }
            current.add(currentStep)
            val parents = if (line.bomRevisionId in visited) emptyList() else sorted(upstream[line.bomRevisionId].orEmpty())
            if (parents.isEmpty()) {
                result += WhereUsedPath(current.toList())
            } else {
                val nextVisited = visited + line.bomRevisionId
                parents.forEach { parent -> visit(parent, nextVisited) }
            }
            current.removeAt(current.lastIndex)
        }
    }

    private fun step(line: PdmBomLine): WhereUsedStep? {
        val bomRevision = bomRevisions[line.bomRevisionId] ?: return null
        val bom = boms[bomRevision.bomId] ?: return null
        val core = coreRevisions[bomRevision.id] ?: return null
        val rootPart = parts[bomRevision.rootPartId] ?: return null
        return WhereUsedStep(
            bomId = bom.id,
            bomRevisionId = bomRevision.id,
            usage = bom.usage,
            revisionLabel = core.revisionLabel,
            iteration = core.iteration,
            state = core.lifecycleState,
            rootPartId = rootPart.id,
            rootPartNumber = rootPart.number,
            rootPartRevisionId = bomRevision.rootPartRevisionId,
            lineKey = line.lineKey,
            quantity = PdmQuantity.format(line.quantity),
        )
    }

    private fun sorted(rows: List<PdmBomLine>) = rows.sortedWith(
        compareBy(
            { bomRevisions[it.bomRevisionId]?.rootPartId?.let { id -> parts[id]?.number } ?: "" },
            { it.bomRevisionId },
            { it.lineKey },
        ),
    )
}
