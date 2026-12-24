package studio.plm.pdm.bom

import java.util.BitSet

/**
 * 라인이 고정한 하위 BOM 개정 아래에 같은 품목이 되풀이되는 경로가 있는지 찾는다. DB를 읽지 않는다.
 *
 * 고정한 자품목은 그 개정의 라인으로, 고정하지 않은 자품목은 그 품목의 현재 라인으로 펼친다. 현재 라인은 [currentRevisionIds],
 * 곧 최신이거나 발행된 개정의 것이다. 품목이 같아도 서로 다른 가지에 있으면 순환이 아니다.
 *
 * 한 번 저장할 때 인스턴스 하나를 만들어 모든 행이 함께 쓴다. 자리마다 한 번만 계산한다.
 *
 * @property edges [currentRevisionIds]와 라인이 고정한 개정, 거기서 다시 고정한 개정의 모든 연결
 */
internal class BomPinnedCycles(private val edges: List<BomEdge>, currentRevisionIds: Set<String>) {
    /** 펼칠 자리. [bomRevisionId]가 없으면 고정하지 않은 자품목이다. */
    private data class Node(val partId: String, val bomRevisionId: String?)

    /** 자리 아래에서 만나는 의심 품목과, 그 자리부터 되풀이되는 경로가 있는지. */
    private class Below(val parts: BitSet, val repeats: Boolean)

    private val byRevision = edges.groupBy { it.bomRevisionId }
    private val currentByPart = edges.filter { it.bomRevisionId in currentRevisionIds }.groupBy { it.rootPartId }

    /** 품목만 봤을 때 되돌아오는 길에 있을 수 있는 품목 → 번호. 정상 데이터에서는 거의 언제나 비어 있다. */
    private val suspects: Map<String, Int> by lazy { partsNearCycles().withIndex().associate { (index, part) -> part to index } }
    private val done = mutableMapOf<Node, Below>()

    fun existsBelow(partId: String, bomRevisionId: String): Boolean =
        suspects.isNotEmpty() && compute(Node(partId, bomRevisionId)).repeats

    /** 깊은 BOM에서 호출 스택이 넘치지 않도록 반복문으로 아래 자리부터 계산한다. */
    private fun compute(start: Node): Below {
        val stack = ArrayDeque<Frame>()
        val open = mutableSetOf<Node>()
        fun enter(node: Node) {
            if (node in done) return
            // 손상된 데이터에서 개정이 자기 위로 돌아왔다. 더 펼치지 않는다.
            if (!open.add(node)) stack.last().repeats = true else stack.addLast(Frame(node, children(node)))
        }
        enter(start)
        while (stack.isNotEmpty()) {
            val frame = stack.last()
            if (frame.next < frame.children.size) {
                enter(frame.children[frame.next++])
                continue
            }
            val parts = BitSet()
            var repeats = frame.repeats
            frame.children.forEach { child ->
                suspects[child.partId]?.let(parts::set)
                done[child]?.let {
                    parts.or(it.parts)
                    repeats = repeats || it.repeats
                }
            }
            if (suspects[frame.node.partId]?.let(parts::get) == true) repeats = true
            done[frame.node] = Below(parts, repeats)
            open.remove(frame.node)
            stack.removeLast()
        }
        return done.getValue(start)
    }

    private class Frame(val node: Node, val children: List<Node>) {
        var next = 0
        var repeats = false
    }

    private fun children(node: Node): List<Node> =
        (if (node.bomRevisionId != null) byRevision[node.bomRevisionId] else currentByPart[node.partId]).orEmpty()
            .map { Node(it.childPartId, it.childBomRevisionId) }
            .distinct()

    /** 품목끼리의 연결에서 하위가 없는 품목과 상위가 없는 품목을 차례로 지우고 남은 품목. */
    private fun partsNearCycles(): Set<String> {
        val down = mutableMapOf<String, MutableSet<String>>()
        val up = mutableMapOf<String, MutableSet<String>>()
        edges.forEach {
            down.getOrPut(it.rootPartId) { mutableSetOf() } += it.childPartId
            up.getOrPut(it.childPartId) { mutableSetOf() } += it.rootPartId
        }
        val remaining = (down.keys + up.keys).toMutableSet()
        fun trim(ahead: Map<String, Set<String>>, behind: Map<String, Set<String>>) {
            val left = remaining.associateWithTo(mutableMapOf()) { part -> ahead[part].orEmpty().count { it in remaining } }
            val ends = ArrayDeque(left.filterValues { it == 0 }.keys)
            while (ends.isNotEmpty()) {
                val part = ends.removeLast()
                remaining -= part
                behind[part].orEmpty().forEach { neighbor ->
                    if (neighbor in remaining && left.merge(neighbor, -1, Int::plus) == 0) ends.addLast(neighbor)
                }
            }
        }
        trim(down, up)
        trim(up, down)
        return remaining
    }
}
