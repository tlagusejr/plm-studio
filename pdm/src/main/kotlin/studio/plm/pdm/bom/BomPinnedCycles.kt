package studio.plm.pdm.bom

/**
 * 라인이 고정한 하위 BOM 개정 아래에 같은 품목이 되풀이되는 경로가 있는지 찾는다. DB를 읽지 않는다.
 *
 * 고정한 자품목은 그 개정의 라인으로, 고정하지 않은 자품목은 그 품목의 현재 라인으로 펼친다. 현재 라인은 [currentRevisionIds],
 * 곧 최신이거나 발행된 개정의 것이다. 품목이 같아도 서로 다른 가지에 있으면 순환이 아니다.
 *
 * @property edges [currentRevisionIds]와 라인이 고정한 개정, 거기서 다시 고정한 개정의 모든 연결
 */
internal class BomPinnedCycles(edges: List<BomEdge>, currentRevisionIds: Set<String>) {
    /** 펼칠 자리. [bomRevisionId]가 없으면 고정하지 않은 자품목이다. */
    private data class Node(val partId: String, val bomRevisionId: String?)

    private val byRevision = edges.groupBy { it.bomRevisionId }
    private val currentByPart = edges.filter { it.bomRevisionId in currentRevisionIds }.groupBy { it.rootPartId }

    fun existsBelow(partId: String, bomRevisionId: String): Boolean {
        val below = reachable(Node(partId, bomRevisionId))
        // 품목만 봐도 되돌아오는 길이 없으면 순환도 없다. 대부분 여기서 끝난다.
        if (!hasPartCycle(below)) return false
        return below.keys.any { node -> reachable(node).values.any { children -> children.any { it.partId == node.partId } } }
    }

    /** [start]와 그 아래의 모든 자리 → 바로 아래 자리. */
    private fun reachable(start: Node): Map<Node, List<Node>> {
        val found = linkedMapOf<Node, List<Node>>()
        val pending = ArrayDeque(listOf(start))
        while (pending.isNotEmpty()) {
            val node = pending.removeLast()
            if (node in found) continue
            found[node] = children(node)
            pending.addAll(found.getValue(node))
        }
        return found
    }

    private fun children(node: Node): List<Node> =
        (if (node.bomRevisionId != null) byRevision[node.bomRevisionId] else currentByPart[node.partId]).orEmpty()
            .map { Node(it.childPartId, it.childBomRevisionId) }
            .distinct()

    /** 품목끼리의 연결에서 하위가 없는 품목부터 지운다. 다 지워지지 않으면 되돌아오는 길이 있다. */
    private fun hasPartCycle(nodes: Map<Node, List<Node>>): Boolean {
        val children = mutableMapOf<String, MutableSet<String>>()
        nodes.forEach { (node, below) -> below.mapTo(children.getOrPut(node.partId) { mutableSetOf() }) { it.partId } }
        val parents = mutableMapOf<String, MutableList<String>>()
        children.forEach { (parent, below) -> below.forEach { parents.getOrPut(it) { mutableListOf() } += parent } }
        val remaining = children.mapValuesTo(mutableMapOf()) { it.value.size }
        val leaves = ArrayDeque(remaining.filterValues { it == 0 }.keys)
        var removed = 0
        while (leaves.isNotEmpty()) {
            removed++
            parents[leaves.removeLast()].orEmpty().forEach { parent ->
                val left = remaining.getValue(parent) - 1
                remaining[parent] = left
                if (left == 0) leaves.addLast(parent)
            }
        }
        return removed < children.size
    }
}
