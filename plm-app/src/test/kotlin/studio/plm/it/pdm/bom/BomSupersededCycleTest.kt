package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply

/**
 * 새 반복으로 대체된 미발행 BOM 개정을 하위로 고정할 때의 품목 순환을 HTTP로 확인한다.
 *
 * 공통 준비: 조립품 X의 첫 반복(X1)은 Y를 쓰고 다음 반복(X2)은 비어 있다. X1은 아무도 고정하지 않아 Y가 X를 쓸 수 있다.
 */
@PdmIntegrationTest
class BomSupersededCycleTest : PdmFixture() {
    private lateinit var scope: Scope
    private lateinit var x: Assembly
    private lateinit var y: Assembly
    private lateinit var x1: String

    /** 품목 하나와 그 품목이 루트인 BOM. */
    private class Assembly(val partId: String, val partRevisionId: String, val bomId: String, var revisionId: String)

    @BeforeEach
    fun setUp() {
        scope = newScope()
        x = assembly("X")
        y = assembly("Y")
        x1 = x.revisionId
    }

    @Test
    fun `대체된 개정을 고정하면 그 아래에서 같은 품목으로 돌아오는 순환을 막고 아무것도 바꾸지 않는다`() {
        supersedeX(line(y))
        // 고정되지 않은 X1은 새 구조를 막지 않는다.
        save(y, line(x)).expect(200)

        val top = assembly("T")
        // T → X1 → Y → X. T 자신은 순환에 없다.
        assertRejected(top, line(x, x1))

        // 최신 개정을 고정하거나 고정하지 않으면 X 아래에 Y가 없으므로 된다.
        save(top, line(x, x.revisionId)).expect(200)
        save(top, line(x)).expect(200)
    }

    @Test
    fun `고정한 개정이 다시 고정한 개정 아래의 순환도 막는다`() {
        val y1 = y.revisionId
        supersedeX(line(y, y1))
        // X1을 고정한 M의 첫 반복도 대체한다.
        val m = assembly("M")
        val m1 = m.revisionId
        save(m, line(x, x1)).expect(200)
        nextIteration(m)
        save(m).expect(200)
        // Y1은 아직 최신이라 그 자리에서 X를 더할 수 있다.
        save(y, line(x, x.revisionId)).expect(200)

        val top = assembly("T")
        assertRejected(top, line(x, x1))
        // T → M1 → X1 → Y1 → X2
        assertRejected(top, line(m, m1))
        // 문제없는 행과 함께 와도 순환이 있는 행만 가리킨다.
        val mixed = save(top, line(y, y1), line(m, m1)).expect(409, "BOM_CYCLE")
        assertThat(mixed["violations"].map { it["field"].asText() }).containsExactly("lines[1].childPartId")
    }

    @Test
    fun `다른 BOM이 이미 고정한 대체된 개정과 이어지는 순환은 지금처럼 막는다`() {
        supersedeX(line(y))
        val top = assembly("T")
        save(top, line(x, x1)).expect(200)

        // T → X1 → Y이므로 Y는 X나 T를 쓸 수 없다.
        assertRejected(y, line(x))
        assertRejected(y, line(top))
    }

    @Test
    fun `같은 품목의 다른 개정이 서로 다른 가지에 있으면 순환이 아니다`() {
        // X1 → Y1(비어 있음), Y2 → X2(비어 있음). 품목만 보면 X와 Y가 서로를 쓰지만 한 경로에 되풀이되지 않는다.
        val y1 = y.revisionId
        supersedeX(line(y, y1))
        nextIteration(y)
        save(y, line(x, x.revisionId)).expect(200)

        val top = assembly("T")
        save(top, line(x, x1)).expect(200)
        save(top, line(x, x1), line(y, y.revisionId)).expect(200)

        val depths = get(scope, "/boms/${top.bomId}/tree")["item"]["nodes"].map { it["depth"].asInt() to it["line"]["childPartId"].asText() }
        assertThat(depths).containsExactly(1 to x.partId, 2 to y.partId, 1 to y.partId, 2 to x.partId)
    }

    @Test
    fun `공유 하위 조립품을 여러 행이 고정해도 순환이 아니다`() {
        val leaf = assembly("L")
        supersedeX(line(y), line(leaf))
        save(y, line(leaf)).expect(200)

        val top = assembly("T")
        save(top, line(x, x1), line(y, y.revisionId), line(x, x1)).expect(200)
    }

    /** X1에 [lines]를 담고, 비어 있는 X2로 대체한다. */
    private fun supersedeX(vararg lines: Map<String, Any?>) {
        save(x, *lines).expect(200)
        nextIteration(x)
        save(x).expect(200)
    }

    private fun assertRejected(target: Assembly, line: Map<String, Any?>) {
        val before = snapshot(target)
        val error = save(target, line).expect(409, "BOM_CYCLE")
        val violation = error["violations"].single()
        assertThat(violation["code"].asText()).isEqualTo("COMPONENT_CYCLE")
        assertThat(violation["field"].asText()).isEqualTo("lines[0].childPartId")
        assertThat(violation["entityId"].asText()).isEqualTo(line["childPartId"])
        assertThat(snapshot(target)).isEqualTo(before)
    }

    private fun snapshot(target: Assembly): List<JsonNode> =
        listOf(get(scope)["scopeVersion"], get(scope, "/boms/${target.bomId}")["item"], get(scope, "/audit")["items"])

    private fun assembly(number: String): Assembly {
        val part = write(scope, "POST", "/parts", mapOf("number" to number, "name" to number, "unit" to "EA"), scope.editor, 201)
        val partRevisionId = part["revision"]["revisionId"].asText()
        val bom = write(scope, "POST", "/boms", mapOf("rootPartId" to part["id"].asText(), "rootPartRevisionId" to partRevisionId), scope.editor, 201)
        return Assembly(part["id"].asText(), partRevisionId, bom["id"].asText(), bom["revision"]["revisionId"].asText())
    }

    private fun nextIteration(target: Assembly) {
        val body = mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to target.partRevisionId)
        target.revisionId = write(scope, "POST", "/boms/${target.bomId}/revisions", body, scope.editor, 201)["revision"]["revisionId"].asText()
    }

    private fun save(target: Assembly, vararg lines: Map<String, Any?>): PdmReply {
        val body = mapOf("rootPartRevisionId" to target.partRevisionId, "lines" to lines.mapIndexed { index, line -> line + ("sortNo" to index) })
        val reply = call("PUT", "${scope.path}/boms/${target.bomId}", scope.editor, scope.version, body)
        if (reply.status == 200) scope.version = reply.json["scopeVersion"].asLong()
        return reply
    }

    private fun line(child: Assembly, childBomRevisionId: String? = null): Map<String, Any?> = mapOf(
        "childPartId" to child.partId, "childPartRevisionId" to child.partRevisionId, "childBomRevisionId" to childBomRevisionId,
        "quantity" to "1", "unit" to "EA",
    )
}
