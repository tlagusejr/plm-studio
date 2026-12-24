package studio.plm.pdm.bom

import studio.plm.core.revision.RevisionView
import studio.plm.pdm.api.PdmQuantity
import studio.plm.pdm.api.WhereUsedPath
import studio.plm.pdm.api.WhereUsedStep
import studio.plm.pdm.part.PdmPart

/** 역조회 전개 결과. [limitExceeded]이면 [paths]는 상한에 걸리기 전에 최상위까지 닿은 경로만 담은 일부다. */
internal data class WhereUsedTrace(val paths: List<WhereUsedPath>, val limitExceeded: Boolean)

/**
 * 역조회에 남은 상한. 여러 품목을 이어서 전개할 때 하나를 함께 쓴다.
 *
 * @property expansions 더 전개할 수 있는 단계 수. 여러 경로가 공유하는 하위 쪽 단계는 한 번만 센다.
 * @property steps 결과에 더 담을 수 있는 단계 수. 공유하는 단계도 경로마다 세므로 응답 크기를 막는다.
 */
internal class WhereUsedBudget(var expansions: Int = MAX_BOM_NODES, var steps: Int = Int.MAX_VALUE)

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

    /**
     * 최상위까지 이어진 경로와 상한 초과 여부를 돌려준다. 상한에 걸려도 예외를 던지지 않으며, 거절할지는 호출자가 정한다.
     *
     * 깊은 BOM에서 호출 스택이 넘치지 않도록 반복문 DFS로 전개한다. 쌓인 프레임이 현재 경로다.
     */
    fun trace(partId: String, partRevisionId: String, budget: WhereUsedBudget = WhereUsedBudget()): WhereUsedTrace {
        val paths = mutableListOf<WhereUsedPath>()
        val current = ArrayList<WhereUsedStep>()
        val visiting = mutableSetOf<String>()
        val stack = ArrayDeque<Frame>()

        stack.addLast(Frame(null, sorted(lines.filter { it.childPartId == partId && it.childPartRevisionId == partRevisionId }).iterator()))
        while (stack.isNotEmpty()) {
            val frame = stack.last()
            if (!frame.lines.hasNext()) {
                stack.removeLast()
                if (frame.bomRevisionId != null) {
                    visiting -= frame.bomRevisionId
                    current.removeAt(current.lastIndex)
                }
                continue
            }
            val line = frame.lines.next()
            val currentStep = step(line) ?: continue
            if (budget.expansions == 0) return WhereUsedTrace(paths, limitExceeded = true)
            budget.expansions--
            current.add(currentStep)
            val parents = if (line.bomRevisionId in visiting) emptyList() else sorted(upstream[line.bomRevisionId].orEmpty())
            if (parents.isEmpty()) {
                if (budget.steps < current.size) return WhereUsedTrace(paths, limitExceeded = true)
                budget.steps -= current.size
                paths += WhereUsedPath(current.toList())
                current.removeAt(current.lastIndex)
            } else {
                visiting += line.bomRevisionId
                stack.addLast(Frame(line.bomRevisionId, parents.iterator()))
            }
        }
        return WhereUsedTrace(paths, limitExceeded = false)
    }

    /** [bomRevisionId]를 하위로 고정한 라인을 차례로 훑는 자리. 맨 아래 프레임은 품목을 직접 쓴 라인이라 개정이 없다. */
    private class Frame(val bomRevisionId: String?, val lines: Iterator<PdmBomLine>)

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
