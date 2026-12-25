package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import studio.plm.pdm.api.MbomLineMapping
import studio.plm.pdm.api.MbomQuantityComparison
import studio.plm.pdm.api.MbomQuantityState.DIFFERENT
import studio.plm.pdm.api.MbomQuantityState.EQUAL
import studio.plm.pdm.api.MbomQuantityState.NOT_COMPARABLE
import java.math.BigDecimal

/** 분할·병합한 행 묶음의 수량 비교. */
class MbomQuantitiesTest {
    private val source = listOf(line("e1", "X.1", "9"), line("e2", "Y.1", "2"), line("e3", "Y.1", "3"))

    @Test
    fun `나눈 행과 합친 행을 묶음마다 한 번씩만 더해 비교한다`() {
        val mbom = listOf(
            line("m1", "X.1", "3"), line("m2", "Y.1", "5.000000"), line("m4", "X.1", "4"), line("m5", "X.1", "2"), line("m6", "Z.1", "1"),
        )

        val result = compare(mbom, "m1" to "e1", "m4" to "e1", "m5" to "e1", "m2" to "e2", "m2" to "e3")

        assertThat(result).containsExactly(
            MbomQuantityComparison(listOf("e1"), listOf("m1", "m4", "m5"), EQUAL, "9", "9"),
            MbomQuantityComparison(listOf("e2", "e3"), listOf("m2"), EQUAL, "5", "5"),
        )
    }

    @Test
    fun `서로 얽힌 다대다 대응도 행마다 한 번만 더한다`() {
        val result = compare(listOf(line("m1", "Y.1", "1"), line("m2", "Y.1", "1.5")), "m1" to "e2", "m1" to "e3", "m2" to "e2", "m2" to "e3")

        assertThat(result).containsExactly(MbomQuantityComparison(listOf("e2", "e3"), listOf("m1", "m2"), DIFFERENT, "5", "2.5"))
    }

    @Test
    fun `품목 개정이나 단위가 섞이면 합계를 내지 않는다`() {
        val result = compare(
            listOf(line("m1", "X.2", "9"), line("m2", "Y.1", "2", unit = "KG"), line("m3", "X.1", "3")),
            "m1" to "e1", "m2" to "e2", "m3" to "e3",
        )

        assertThat(result.map { it.state }).containsExactly(NOT_COMPARABLE, NOT_COMPARABLE, NOT_COMPARABLE)
        assertThat(result.flatMap { listOf(it.sourceTotal, it.mbomTotal) }).containsOnlyNulls()
    }

    @Test
    fun `행이 많아도 묶음마다 전체 행을 다시 읽지 않는다`() {
        class Counted(private val rows: List<PdmBomLine>) : AbstractList<PdmBomLine>() {
            var reads = 0
            override val size get() = rows.size
            override fun get(index: Int) = rows[index].also { reads++ }
        }
        val size = 2_000
        val sources = Counted(List(size) { line("e$it", "X.1", "1") })
        val mbom = Counted(List(size) { line("m$it", "X.1", "1") })

        val result = MbomQuantities.compare(List(size) { MbomLineMapping("m$it", "e$it") }, sources, mbom)

        assertThat(result.map { it.lineKeys.single() to it.sourceLineKeys.single() }).isEqualTo(List(size) { "m$it" to "e$it" })
        assertThat(sources.reads + mbom.reads).isLessThanOrEqualTo(size * 5)
    }

    private fun compare(mbom: List<PdmBomLine>, vararg mappings: Pair<String, String>) =
        MbomQuantities.compare(mappings.map { (line, sourceLine) -> MbomLineMapping(line, sourceLine) }, source, mbom)

    private fun line(key: String, revision: String, quantity: String, unit: String = "EA") =
        PdmBomLine("revision", key, 0, revision.substringBefore('.'), revision, null, BigDecimal(quantity), unit, null)
}
