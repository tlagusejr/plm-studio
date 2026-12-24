package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Assertions.assertTimeoutPreemptively
import org.junit.jupiter.api.Test
import java.time.Duration
import kotlin.random.Random

/** 개정 이름은 `품목+번호`다. 예: `x1`은 품목 `x`의 첫 반복이다. */
class BomPinnedCyclesTest {
    private fun edge(revision: String, child: String): BomEdge {
        val pinned = child.takeIf { it.last().isDigit() }
        return BomEdge(revision, part(revision), part(child), pinned)
    }

    private fun part(name: String) = name.trimEnd { it.isDigit() }

    private fun cycles(vararg edges: Pair<String, String>, current: Set<String> = emptySet()) =
        BomPinnedCycles(edges.map { edge(it.first, it.second) }, current)

    @Test
    fun `고정하지 않은 자품목은 현재 개정으로만 펼친다`() {
        // y1은 대체됐다. x1 → y → (y2) → 없음
        val edges = arrayOf("x1" to "y", "y1" to "x")
        assertThat(cycles(*edges, current = setOf("y2")).existsBelow("x", "x1")).isFalse()
        assertThat(cycles(*edges, current = setOf("y1")).existsBelow("x", "x1")).isTrue()
    }

    @Test
    fun `한 경로에 되풀이된 품목만 순환이다`() {
        assertThat(cycles("x1" to "y1", "y1" to "x2").existsBelow("x", "x1")).isTrue()
        // m1 → x1 → y1, m1 → y2 → x2: 가지가 다르다.
        val branches = arrayOf("m1" to "x1", "x1" to "y1", "m1" to "y2", "y2" to "x2")
        assertThat(cycles(*branches).existsBelow("m", "m1")).isFalse()
        assertThat(cycles(*branches, "x2" to "y1").existsBelow("m", "m1")).isTrue()
    }

    @Test
    fun `시작한 품목이 아닌 품목의 순환도 찾는다`() {
        assertThat(cycles("m1" to "x1", "x1" to "y1", "y1" to "x2").existsBelow("m", "m1")).isTrue()
        // 손상된 데이터처럼 개정이 자기 자신으로 돌아와도 끝난다.
        assertThat(cycles("m1" to "x1", "x1" to "y1", "y1" to "x1").existsBelow("m", "m1")).isTrue()
        assertThat(cycles("m1" to "m1").existsBelow("m", "m1")).isTrue()
    }

    @Test
    fun `공유가 겹친 깊은 구조도 경로 수만큼 늘지 않는다`() {
        // 단마다 다음 단을 두 갈래로 쓰므로 경로는 2의 2000제곱이다.
        val depth = 2000
        val shared = (0 until depth).flatMap { level ->
            listOf("${left(level)}1" to "${right(level)}1", "${left(level)}1" to "${left(level + 1)}1", "${right(level)}1" to "${left(level + 1)}1")
        }
        // 맨 아래에 품목만 보면 돌아오지만 가지가 달라 순환이 아닌 구조를 둔다. 모든 상위 자리가 계산에 들어간다.
        val branches = arrayOf("${left(depth)}1" to "x1", "x1" to "y1", "${left(depth)}1" to "y2", "y2" to "x2")
        val top = left(0)
        assertTimeoutPreemptively(Duration.ofSeconds(5)) {
            assertThat(cycles(*shared.toTypedArray()).existsBelow(top, "${top}1")).isFalse()

            val fine = cycles(*shared.toTypedArray(), *branches)
            (0 until depth).forEach { assertThat(fine.existsBelow(left(it), "${left(it)}1")).isFalse() }

            val closed = cycles(*shared.toTypedArray(), *branches, "x2" to "${right(depth / 2)}2")
            assertThat(closed.existsBelow(top, "${top}1")).isTrue()
            // 돌아온 품목보다 아래에서 시작하면 되풀이되지 않는다.
            assertThat(closed.existsBelow(left(depth), "${left(depth)}1")).isFalse()
        }
    }

    @Test
    fun `행마다 따로 물어도 앞의 답이 뒤의 답을 바꾸지 않는다`() {
        val edges = arrayOf("m1" to "x1", "x1" to "y1", "y1" to "x2", "n1" to "y1", "n1" to "z1", "z1" to "x2")
        val order = listOf("y1" to false, "x1" to true, "z1" to false, "n1" to false, "m1" to true)
        listOf(order, order.reversed()).forEach { names ->
            val finder = cycles(*edges)
            names.forEach { (name, expected) -> assertThat(finder.existsBelow(part(name), name)).describedAs(name).isEqualTo(expected) }
        }
    }

    @Test
    fun `발행된 개정에만 남은 연결도 고정하지 않은 자품목을 펼칠 때 본다`() {
        // y의 발행본 y1은 x를 쓰고 최신 y2는 비어 있다.
        assertThat(cycles("x1" to "y", "y1" to "x", current = setOf("y1", "y2")).existsBelow("x", "x1")).isTrue()
    }

    @Test
    fun `작은 임의 구조에서 모든 경로를 직접 따라간 답과 같다`() {
        val random = Random(43)
        var repeated = 0
        repeat(3000) { round ->
            val revisions = "abcde".flatMap { part -> (1..2).map { "$part$it" } }
            val edges = List(random.nextInt(1, 14)) {
                revisions.random(random) to (revisions + "abcde".map(Char::toString)).random(random)
            }.distinct()
            val current = revisions.filterTo(mutableSetOf()) { random.nextInt(3) > 0 }
            val finder = cycles(*edges.toTypedArray(), current = current)
            revisions.forEach { start ->
                val expected = repeatsOnSomePath(start, emptySet(), edges, current)
                if (expected) repeated++
                assertThat(finder.existsBelow(part(start), start)).describedAs("$round: $start $edges $current").isEqualTo(expected)
            }
        }
        assertThat(repeated).isBetween(1000, 29000)
    }

    private fun repeatsOnSomePath(name: String, above: Set<String>, edges: List<Pair<String, String>>, current: Set<String>): Boolean {
        if (part(name) in above) return true
        val from = if (name.last().isDigit()) setOf(name) else current.filterTo(mutableSetOf()) { part(it) == name }
        return edges.any { (parent, child) -> parent in from && repeatsOnSomePath(child, above + part(name), edges, current) }
    }

    private fun left(level: Int) = "l${letters(level)}"

    private fun right(level: Int) = "r${letters(level)}"

    /** 숫자를 품목 이름에 쓸 수 있는 글자로 바꾼다. */
    private fun letters(value: Int) = value.toString().map { 'a' + (it - '0') }.joinToString("")
}
