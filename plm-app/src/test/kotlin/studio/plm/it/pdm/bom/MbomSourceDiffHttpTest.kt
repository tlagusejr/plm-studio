package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** MBOM이 고정한 원본 EBOM 개정과 그 EBOM의 다른 발행 개정을 비교하는 HTTP 계약. */
@PdmIntegrationTest
class MbomSourceDiffHttpTest(@Autowired private val jdbc: JdbcTemplate) : BomTreeDepthFixture() {
    /** docs/pdm/mbom.md 4장의 예시. R의 EBOM은 X 9(하위 EBOM 고정), Y 2, Y 3의 세 행이고 모두 발행했다. */
    private inner class Walkthrough {
        val r = part("R")
        val x = part("X")
        val y = part("Y")
        val z = part("Z")
        val w = part("W")
        val bomX = bom(x)
        val bomR = bom(r, line(x, bomX, "9", 1), line(y, quantity = "2", sortNo = 2), line(y, quantity = "3", sortNo = 3))

        init {
            release(listOf(r, x, y, z, w).map { item("PART", it) } + listOf(bomX, bomR).map { item("BOM", it) })
        }

        val e1 = bomR.key(0)
        val e2 = bomR.key(1)
        val e3 = bomR.key(2)
    }

    @Test
    fun `원본의 새 발행본에서 바뀐 행마다 분할, 병합, 대응 없음의 MBOM 행을 함께 준다`() {
        val made = Walkthrough()
        val mbom = createMbom(made.bomR)
        val m1 = mbom.key(0)
        val m2 = mbom.key(1)
        // 행 편집 API(#25)가 없으므로 직접 넣는다. e1은 m1·m4·m5로 나누고, e2·e3은 m2로 합치고, m6은 원본이 없다.
        val m4 = insertLine(mbom, made.x, sortNo = 4)
        val m5 = insertLine(mbom, made.x, sortNo = 5)
        val m6 = insertLine(mbom, made.z, sortNo = 6)
        val m3 = mbom.key(2)
        jdbc.update("delete from pdm_mbom_line_map where mbom_revision_id = ? and mbom_line_key = ?", mbom.revisionId, m3)
        jdbc.update("delete from pdm_bom_line where bom_revision_id = ? and line_key = ?", mbom.revisionId, m3)
        map(mbom, m4, made.bomR, made.e1)
        map(mbom, m5, made.bomR, made.e1)
        map(mbom, m2, made.bomR, made.e3)

        // e1 수량, e2 고정 개정, e3 삭제, e4 추가.
        val y2 = revise("PART", made.y, made.r)
        release(listOf(item("PART", y2, made.y)))
        val next = nextEbom(
            made,
            keyed(made.e1, line(made.x, made.bomX, "10", 1)),
            keyed(made.e2, line(y2, quantity = "2", sortNo = 2)),
            line(made.w, quantity = "4", sortNo = 4),
        )
        val before = state(mbom)

        val diff = diff(mbom)

        assertThat(diff["scopeVersion"].asLong()).isEqualTo(scope.version)
        val item = diff["item"]
        assertThat(item["bomId"].asText()).isEqualTo(mbom.id)
        assertThat(item["mbomRevisionId"].asText()).isEqualTo(mbom.revisionId)
        assertThat(item["source"]).isEqualTo(mbom["source"])
        assertThat(item["target"]["ebomRevisionId"].asText()).isEqualTo(next.revisionId)
        assertThat(item["status"].asText()).isEqualTo("CHANGES")
        val e4 = next["lines"].last()["lineKey"].asText()
        assertThat(item["entries"].map { Triple(it["sourceLineKey"].asText(), kinds(it), lineKeys(it)) }).containsExactly(
            Triple(made.e1, listOf("QUANTITY_CHANGED"), listOf(m1, m4, m5)),
            Triple(made.e2, listOf("REVISION_CHANGED"), listOf(m2)),
            Triple(made.e3, listOf("REMOVED"), listOf(m2)),
            Triple(e4, listOf("ADDED"), emptyList()),
        )
        assertThat(item["entries"].flatMap(::lineKeys)).doesNotContain(m6)
        val changed = item["entries"][0]
        assertThat(changed["before"]["quantity"].asText() to changed["after"]["quantity"].asText()).isEqualTo("9" to "10")
        assertThat(item["entries"][2]["after"].isNull && item["entries"][3]["before"].isNull).isTrue()
        // 대상을 직접 지정해도 같고, 아무것도 바뀌지 않는다.
        assertThat(diff(mbom, "targetEbomRevisionId=${next.revisionId}&mbomRevisionId=${mbom.revisionId}")).isEqualTo(diff)
        assertThat(state(mbom)).isEqualTo(before)
    }

    @Test
    fun `새 발행본이 없으면 NO_NEW_REVISION이고 행이 같은 새 발행본은 NO_CHANGE다`() {
        val made = Walkthrough()
        val mbom = createMbom(made.bomR)

        fun assertNoNewRevision() {
            val item = diff(mbom)["item"]
            assertThat(item["status"].asText()).isEqualTo("NO_NEW_REVISION")
            assertThat(item["entries"]).isEmpty()
            assertThat(item["target"]).isEqualTo(item["source"])
            assertThat(diff(mbom, "targetEbomRevisionId=${made.bomR.revisionId}")["item"]).isEqualTo(item)
        }
        assertNoNewRevision()
        // 작성 중인 새 개정은 새 발행본이 아니다.
        val draft = revise("BOM", made.bomR, made.r)
        assertNoNewRevision()

        release(listOf(item("BOM", draft, made.bomR)))
        val same = diff(mbom)["item"]
        assertThat(same["status"].asText()).isEqualTo("NO_CHANGE")
        assertThat(same["target"]["ebomRevisionId"].asText()).isEqualTo(draft.revisionId)
        assertThat(same["entries"]).isEmpty()
        // 새 발행본이 있으면 원본 자신은 "다른 개정"이 아니다.
        rejected(call("GET", path(mbom, "targetEbomRevisionId=${made.bomR.revisionId}"), scope.viewer), "OUT_OF_RANGE")
    }

    @Test
    fun `하위 BOM의 고정만 바뀌어도 개정 변경이고 대응이 없는 원본 행은 빈 목록이며 과거 발행본도 고를 수 있다`() {
        val made = Walkthrough()
        val mbom = createMbom(made.bomR)
        jdbc.update("delete from pdm_mbom_line_map where mbom_revision_id = ?", mbom.revisionId)
        val nextX = revise("BOM", made.bomX, made.x)
        release(listOf(item("BOM", nextX, made.bomX)))
        val second = nextEbom(
            made,
            keyed(made.e1, line(made.x, nextX, "9", 1)),
            keyed(made.e2, line(made.y, quantity = "2", sortNo = 2)),
            keyed(made.e3, line(made.y, quantity = "3", sortNo = 3)),
        )
        val third = revise("BOM", second, made.r)
        release(listOf(item("BOM", third, second)))

        val older = diff(mbom, "targetEbomRevisionId=${second.revisionId}")["item"]

        assertThat(older["status"].asText()).isEqualTo("CHANGES")
        assertThat(older["target"]["ebomRevisionId"].asText()).isEqualTo(second.revisionId)
        assertThat(older["entries"].map { Triple(it["sourceLineKey"].asText(), kinds(it), lineKeys(it)) })
            .containsExactly(Triple(made.e1, listOf("REVISION_CHANGED"), emptyList()))
        assertThat(diff(mbom)["item"]["target"]["ebomRevisionId"].asText()).isEqualTo(third.revisionId)
    }

    @Test
    fun `비교할 수 없는 개정은 400이고 없거나 다른 범위는 404이며 비멤버는 403이다`() {
        val made = Walkthrough()
        val mbom = createMbom(made.bomR)
        val draft = revise("BOM", made.bomR, made.r)
        val home = scope
        scope = newScope()
        val foreign = bom(part("F"))
        val foreignScope = scope
        scope = home
        val before = state(mbom)

        fun target(revisionId: String) = call("GET", path(mbom, "targetEbomRevisionId=$revisionId"), scope.viewer)
        rejected(target(draft.revisionId), "COMPONENT_NOT_RELEASED")
        rejected(target(made.bomX.revisionId), "COMPONENT_MISMATCH")
        rejected(target(mbom.revisionId), "COMPONENT_MISMATCH")
        target(foreign.revisionId).expect(404, "NOT_FOUND")
        target(UUID.randomUUID().toString()).expect(404, "NOT_FOUND")
        target(made.bomR.revisionId.uppercase()).expect(404, "NOT_FOUND")

        fun status(url: String, login: String?) = call("GET", url, login).status
        assertThat(status(path(mbom), null)).isEqualTo(401)
        assertThat(status(path(mbom), scope.outsider)).isEqualTo(403)
        assertThat(status("${foreignScope.path}/boms/${mbom.id}/source-diff", foreignScope.viewer)).isEqualTo(404)
        assertThat(status("${scope.path}/boms/${UUID.randomUUID()}/source-diff", scope.viewer)).isEqualTo(404)
        assertThat(status(path(mbom, "mbomRevisionId=${UUID.randomUUID()}"), scope.viewer)).isEqualTo(404)
        assertThat(status(path(mbom, "mbomRevisionId=${made.bomR.revisionId}"), scope.viewer)).isEqualTo(404)
        // EBOM에는 원본이 없다.
        assertThat(status("${scope.path}/boms/${made.bomR.id}/source-diff", scope.viewer)).isEqualTo(404)
        listOf(scope.manager, scope.editor, scope.approver).forEach { assertThat(status(path(mbom), it)).isEqualTo(200) }
        assertThat(state(mbom)).isEqualTo(before)
    }

    @Test
    fun `바뀐 행과 대응이 많아도 질의 수는 같다`() {
        fun selects(size: Int): Int {
            val root = part("R$size")
            val child = part("C$size")
            val ebom = bom(root, *Array(size) { line(child, sortNo = it) })
            release(listOf(item("PART", root), item("PART", child), item("BOM", ebom)))
            val mbom = createMbom(ebom)
            val next = revise("BOM", ebom, root)
            val lines = ebom["lines"].mapIndexed { index, it -> keyed(it["lineKey"].asText(), line(child, quantity = "2", sortNo = index)) }
            write(scope, "PUT", "/boms/${ebom.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines))
            release(listOf(item("BOM", next, ebom)))
            val captured = sql.capture { assertThat(diff(mbom)["item"]["entries"]).hasSize(size) }
            return captured.selectCount
        }

        assertThat(selects(120)).isEqualTo(selects(2))
    }

    private fun path(mbom: JsonNode, query: String = "") = "${scope.path}/boms/${mbom.id}/source-diff?$query"

    private fun diff(mbom: JsonNode, query: String = ""): JsonNode = call("GET", path(mbom, query), scope.viewer).expect(200)

    private fun rejected(reply: PdmReply, code: String) {
        val error = reply.expect(400, "INVALID_INPUT")
        assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly(code to "targetEbomRevisionId")
    }

    /** 버전, 감사, MBOM 상세, 원본과 대응의 행 수. */
    private fun state(mbom: JsonNode): List<Any?> = listOf(get(scope, "/boms/${mbom.id}"), get(scope, "/audit")) +
        listOf("pdm_bom_line", "pdm_mbom_source", "pdm_mbom_line_map", "core_revision")
            .map { jdbc.queryForObject("select count(*) from $it", Int::class.java) }

    private fun JsonNode.key(index: Int): String = this["lines"][index]["lineKey"].asText()

    private fun kinds(entry: JsonNode) = entry["kinds"].map { it.asText() }

    private fun lineKeys(entry: JsonNode) = entry["lineKeys"].map { it.asText() }

    private fun keyed(lineKey: String, line: Map<String, Any?>) = line + ("lineKey" to lineKey)

    /** 원본 EBOM의 새 개정을 만들어 행을 바꾸고 발행한다. */
    private fun nextEbom(made: Walkthrough, vararg lines: Map<String, Any?>): JsonNode {
        revise("BOM", made.bomR, made.r)
        val saved = write(scope, "PUT", "/boms/${made.bomR.id}", mapOf("rootPartRevisionId" to made.r.revisionId, "lines" to lines.toList()))
        release(listOf(item("BOM", saved, made.bomR)))
        return saved
    }

    private fun createMbom(ebom: JsonNode): JsonNode =
        write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)

    private fun insertLine(mbom: JsonNode, child: JsonNode, sortNo: Int): String {
        val lineKey = UUID.randomUUID().toString()
        jdbc.update(
            "insert into pdm_bom_line (id, bom_revision_id, line_key, sort_no, child_part_id, child_part_revision_id, " +
                "quantity, unit, version, created_at, updated_at) select ?, id, ?, ?, ?, ?, 1, 'EA', 0, created_at, updated_at from pdm_bom_revision where id = ?",
            UUID.randomUUID().toString(), lineKey, sortNo, child.id, child.revisionId, mbom.revisionId,
        )
        return lineKey
    }

    private fun map(mbom: JsonNode, mbomLineKey: String, ebom: JsonNode, ebomLineKey: String) {
        jdbc.update(
            "insert into pdm_mbom_line_map (mbom_revision_id, mbom_line_key, ebom_revision_id, ebom_line_key) values (?, ?, ?, ?)",
            mbom.revisionId, mbomLineKey, ebom.revisionId, ebomLineKey,
        )
    }

    private fun revise(type: String, released: JsonNode, root: JsonNode): JsonNode {
        val body = mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId)
        return write(scope, "POST", "/${if (type == "BOM") "boms" else "parts"}/${released.id}/revisions", body, scope.editor, 201)
    }

    private fun item(type: String, target: JsonNode, from: JsonNode? = null) =
        mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to from?.revisionId, "toRevisionId" to target.revisionId)

    private fun release(items: List<Map<String, Any?>>) {
        val number = "ECO-${UUID.randomUUID().toString().take(8)}"
        val id = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "변경"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items), scope.editor)
        val approvers = mapOf("approverIds" to listOf(uid(scope.approver)))
        val approvalId = write(scope, "POST", "/ecos/$id/submit", approvers, scope.editor)["lastApprovalId"].asText()
        val decided = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }
}
