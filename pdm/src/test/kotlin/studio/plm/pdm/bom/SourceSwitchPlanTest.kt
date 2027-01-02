package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import studio.plm.pdm.api.MbomLineMapping
import java.math.BigDecimal

class SourceSwitchPlanTest {
    private fun row(parent: String, key: String, part: String = "X", rev: String = "A", pin: String? = null) =
        PdmBomLine(parent, key, 1, part, rev, pin, BigDecimal.ONE, "EA", null)

    @Test
    fun carryOnlySurvivingDirectEdgesWithoutInferringLinksFromRepeatedParts() {
        val split = listOf(MbomLineMapping("m1", "a"), MbomLineMapping("m2", "a"))
        val merge = listOf(MbomLineMapping("m3", "b"), MbomLineMapping("m3", "c"))
        val other = listOf("deleted", "replaced", "rev", "pin", "ambiguous").map { MbomLineMapping("m4", it) }
        val links = split + merge + other
        val old = (links.map { it.sourceLineKey } + "omitted").distinct().map { row("old", it) }
        val next = listOf(
            row("next", "a").apply { quantity = BigDecimal.TEN; unit = "BOX" },
            row("next", "b"), row("next", "c"), row("next", "new"), row("next", "omitted"),
            row("foreign", "deleted"), row("next", "replaced", part = "Y"), row("next", "rev", rev = "B"),
            row("next", "pin", pin = "child"), row("next", "ambiguous"), row("next", "ambiguous"),
        )
        val plan = planSourceSwitch("m", "old", "next", links, old + next)
        assertThat(plan.kept).isEqualTo(split + merge)
        assertThat(plan.lost).isEqualTo(other.size)
        assertThat(links).isEqualTo(split + merge + other)
    }
}
