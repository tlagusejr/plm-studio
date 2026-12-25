package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionView
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.WhereUsedPath
import studio.plm.pdm.part.PdmPart
import java.math.BigDecimal
import java.time.Instant

/** 역조회 계산기를 DB 없이 합성 BOM으로 확인한다. BOM마다 개정은 하나이고 ID는 "bom-<루트 품목>", "rev-<루트 품목>"이다. */
class BomWhereUsedTest {
    private val parts = linkedMapOf<String, PdmPart>()
    private val boms = mutableMapOf<String, PdmBomView>()
    private val revisions = mutableMapOf<String, PdmBomRevision>()
    private val lines = mutableListOf<PdmBomLine>()

    @Test
    fun `사용한 BOM이 없으면 빈 경로이고 상한에 걸리지 않는다`() {
        part("leaf")

        val trace = trace("leaf")

        assertThat(trace.paths).isEmpty()
        assertThat(trace.limitExceeded).isFalse()
    }

    @Test
    fun `직접 사용한 라인을 모품목 번호와 라인 키 순서로 돌려준다`() {
        use("leaf", root = "B", key = "2")
        use("leaf", root = "B", key = "1")
        use("leaf", root = "A", key = "9")

        assertThat(routes("leaf")).containsExactly("A#9", "B#1", "B#2")
    }

    @Test
    fun `3단 구조를 최상위까지 한 경로로 잇는다`() {
        use("leaf", root = "A")
        use("A", root = "B", pinned = true)
        use("B", root = "C", pinned = true)

        assertThat(routes("leaf")).containsExactly("A#1 B#1 C#1")
    }

    @Test
    fun `하위 BOM을 고정하지 않은 상위 라인은 잇지 않는다`() {
        use("leaf", root = "A")
        use("A", root = "B", pinned = false)

        assertThat(routes("leaf")).containsExactly("A#1")
    }

    @Test
    fun `공유 하위 조립품은 상위 경로마다 따로 돌려준다`() {
        use("leaf", root = "S")
        use("S", root = "X", pinned = true)
        use("S", root = "Y", pinned = true)
        use("X", root = "Z", pinned = true)
        use("Y", root = "Z", key = "2", pinned = true)
        use("Z", root = "T", pinned = true)

        // 첫 경로가 지나간 Z를 다시 지나야 하므로 방문 기록이 남아 있으면 둘째 경로가 끊긴다.
        assertThat(routes("leaf")).containsExactly("S#1 X#1 Z#1 T#1", "S#1 Y#1 Z#2 T#1")
    }

    @Test
    fun `손상된 순환 데이터는 한 바퀴를 돈 자리에서 끊는다`() {
        use("leaf", root = "A")
        use("A", root = "B", pinned = true)
        use("B", root = "A", key = "2", pinned = true)

        val trace = trace("leaf")

        assertThat(trace.limitExceeded).isFalse()
        assertThat(routes("leaf")).containsExactly("A#1 B#1 A#2")
    }

    @Test
    fun `순환에서 빠져나온 뒤 형제 경로는 순환의 방문 기록에 막히지 않는다`() {
        use("leaf", root = "A")
        use("A", root = "B", pinned = true)
        use("B", root = "A", key = "2", pinned = true)
        use("A", root = "C", pinned = true)
        use("B", root = "C", key = "2", pinned = true)

        assertThat(routes("leaf")).containsExactly("A#1 B#1 A#2", "A#1 B#1 C#2", "A#1 C#1")
    }

    @Test
    fun `5000단계 한 줄 체인을 스택 오류 없이 잇는다`() {
        chain(MAX_BOM_NODES)

        val trace = trace("leaf")

        assertThat(trace.limitExceeded).isFalse()
        assertThat(trace.paths).hasSize(1)
        assertThat(trace.paths.single().steps).hasSize(MAX_BOM_NODES)
        assertThat(trace.paths.single().steps.first().rootPartNumber).isEqualTo("P1")
        assertThat(trace.paths.single().steps.last().rootPartNumber).isEqualTo("P$MAX_BOM_NODES")
    }

    @Test
    fun `5001단계 체인은 예외 없이 상한 초과를 알린다`() {
        chain(MAX_BOM_NODES + 1)

        val trace = trace("leaf")

        assertThat(trace.limitExceeded).isTrue()
        assertThat(trace.paths).isEmpty()
    }

    @Test
    fun `상한에 걸리면 그 전에 최상위까지 닿은 경로만 남긴다`() {
        use("leaf", root = "A-first")
        chain(MAX_BOM_NODES)

        val trace = trace("leaf")

        assertThat(trace.limitExceeded).isTrue()
        assertThat(trace.paths.map(::route)).containsExactly("A-first#1")
    }

    @Test
    fun `여러 품목이 상한을 함께 쓰면 뒤의 품목은 남은 만큼만 전개한다`() {
        use("leaf", root = "P1")
        use("P1", root = "P2", pinned = true)
        use("other", root = "Q1")
        use("other", root = "Q2")
        val budget = WhereUsedBudget(expansions = 3)

        assertThat(trace("leaf", budget)).satisfies({ assertThat(it.limitExceeded).isFalse() }, { assertThat(it.paths).hasSize(1) })
        assertThat(trace("other", budget)).satisfies({ assertThat(it.limitExceeded).isTrue() }, { assertThat(it.paths.map(::route)).containsExactly("Q1#1") })
        assertThat(trace("unused", budget).limitExceeded).describedAs("쓰는 곳이 없으면 상한과 무관하다").isFalse()
    }

    @Test
    fun `공유한 단계도 결과에 담는 만큼 센다`() {
        // 공유한 P1은 한 번만 전개하지만 두 경로에 모두 담긴다.
        use("leaf", root = "P1")
        use("P1", root = "P2", pinned = true)
        use("P1", root = "P3", pinned = true)

        assertThat(trace("leaf", WhereUsedBudget(steps = 4)).limitExceeded).isFalse()
        val cut = trace("leaf", WhereUsedBudget(steps = 3))
        assertThat(cut.limitExceeded).isTrue()
        assertThat(cut.paths.map(::route)).containsExactly("P1#1 P2#1")
    }

    /** leaf를 쓰는 P1부터 P<levels>까지 한 줄로 쌓는다. */
    private fun chain(levels: Int) {
        use("leaf", root = "P1")
        for (level in 2..levels) use("P${level - 1}", root = "P$level", pinned = true)
    }

    private fun trace(partId: String, budget: WhereUsedBudget = WhereUsedBudget()) =
        BomWhereUsed(lines, revisions, boms, parts, revisions.mapValues { core(it.value) }).trace(partId, "$partId-rev", budget)

    private fun routes(partId: String) = trace(partId).paths.map(::route)

    private fun route(path: WhereUsedPath) = path.steps.joinToString(" ") { "${it.rootPartNumber}#${it.lineKey}" }

    private fun part(id: String) = parts.getOrPut(id) { PdmPart("scope", id, "owner") }

    /** [root]의 BOM에 [child]를 쓰는 라인을 넣는다. [pinned]이면 child의 BOM 개정을 하위로 고정한다. */
    private fun use(child: String, root: String, key: String = "1", pinned: Boolean = false) {
        part(child)
        part(root)
        boms.getOrPut("bom-$root") { PdmBomView("scope", root, BomUsage.EBOM, "owner") }
        revisions.getOrPut("rev-$root") { PdmBomRevision("rev-$root", "bom-$root", root, "$root-rev") }
        lines += PdmBomLine("rev-$root", key, 0, child, "$child-rev", if (pinned) "rev-$child" else null, BigDecimal.ONE, "EA", null)
    }

    private fun core(row: PdmBomRevision) = RevisionView(
        id = row.id,
        ownerRef = ExternalArtifactRef(ModuleCodes.PDM, PdmRefs.BOM, row.bomId),
        revisionLabel = "A",
        iteration = 1,
        sequenceNo = 1,
        lifecycleState = LifecycleState.RELEASED,
        createdBy = "owner",
        createdAt = Instant.EPOCH,
        note = null,
        file = null,
    )
}
