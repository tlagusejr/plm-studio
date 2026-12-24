package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.time.Duration
import org.junit.jupiter.api.Assertions.assertTimeoutPreemptively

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
        // 단마다 다음 단을 두 갈래로 쓰므로 경로는 2의 300제곱이다.
        val edges = (0 until 300).flatMap { level ->
            listOf("l${letters(level)}1" to "r${letters(level)}1", "l${letters(level)}1" to "l${letters(level + 1)}1", "r${letters(level)}1" to "l${letters(level + 1)}1")
        }
        assertTimeoutPreemptively(Duration.ofSeconds(5)) {
            assertThat(cycles(*edges.toTypedArray()).existsBelow("l${letters(0)}", "l${letters(0)}1")).isFalse()
            val closed = edges + ("l${letters(300)}1" to "r${letters(150)}2")
            assertThat(cycles(*closed.toTypedArray()).existsBelow("l${letters(0)}", "l${letters(0)}1")).isTrue()
        }
    }

    /** 숫자를 품목 이름에 쓸 수 있는 글자로 바꾼다. */
    private fun letters(value: Int) = value.toString().map { 'a' + (it - '0') }.joinToString("")
}
