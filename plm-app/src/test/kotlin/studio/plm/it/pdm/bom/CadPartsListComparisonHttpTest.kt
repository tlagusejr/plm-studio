package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post as httpPost
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** CAD 부품 목록과 저장된 EBOM 개정을 비교하는 HTTP 계약. */
@PdmIntegrationTest
class CadPartsListComparisonHttpTest(@Autowired private val jdbc: JdbcTemplate) : BomTreeDepthFixture() {
    @Test
    fun `직접 라인만 비교해 상태마다 한 묶음씩 주고 아무것도 바꾸지 않는다`() {
        val sub = part("SUB")
        val deep = part("DEEP")
        val subBom = bom(sub, line(deep, quantity = "7"))
        val root = bom(
            part("ROOT"),
            line(sub, subBom, "1", 1),
            line(part("0012"), quantity = "2", sortNo = 2),
            line(part("UNIT"), quantity = "3", sortNo = 3),
            line(part("GONE"), quantity = "4", sortNo = 4),
            line(part("TWICE"), quantity = "5", sortNo = 5),
        )
        val before = state(root)

        lateinit var json: JsonNode
        val captured = sql.capture {
            json = compare(
                root,
                cad(2, " sub ", "1.000", "ea"), cad(3, "0012", "2.5", null), cad(4, "UNIT", "3", "M"),
                cad(7, "TWICE", "3"), cad(6, "TWICE", "2"), cad(8, "12"),
            ).expect(200)
        }

        assertThat(json.fieldNames().asSequence().toList()).containsExactlyInAnyOrder("scopeVersion", "item")
        assertThat(json["scopeVersion"].asLong()).isEqualTo(scope.version)
        val item = json["item"]
        assertThat(item["bomId"].asText()).isEqualTo(root.id)
        assertThat(item["bomRevisionId"].asText()).isEqualTo(root.revisionId)
        assertThat(statuses(item)).containsExactly(
            "0012" to "QUANTITY_DIFFERENCE", "12" to "CAD_ONLY", "GONE" to "EBOM_ONLY", "SUB" to "MATCH",
            "TWICE" to "DUPLICATE", "UNIT" to "UNIT_DIFFERENCE",
        )
        val rows = item["rows"].associateBy { it["partNumber"].asText() }
        assertThat(rows.getValue("SUB")["cad"]).isEqualTo(mapper.readTree("""[{"rowNumber":2,"partNumber":" sub ","quantity":"1.000","unit":"ea"}]"""))
        assertThat(rows.getValue("SUB")["ebom"])
            .isEqualTo(
                mapper.readTree(
                    """[{"lineKey":"${root["lines"][0]["lineKey"].asText()}","sortNo":1,"partNumber":"SUB",
                        "childPartRevisionId":"${sub.revisionId}",
                        "childPartRevisionLabel":"${root["lines"][0]["childPartRevisionLabel"].asText()}",
                        "childPartIteration":1,"quantity":"1","unit":"EA","note":null}]""",
                ),
            )
        assertThat(rows.getValue("0012")["cad"][0]["unit"].isNull).isTrue()
        assertThat(rows.getValue("12")["ebom"]).isEmpty()
        assertThat(rows.getValue("GONE")["cad"]).isEmpty()
        assertThat(rows.getValue("TWICE")["cad"].map { it["rowNumber"].asInt() }).containsExactly(6, 7)

        assertThat(captured.insertCount + captured.updateCount + captured.deleteCount).isZero()
        assertThat(captured.statements.filter { it.isForUpdate }).isEmpty()
        assertThat(state(root)).isEqualTo(before)
    }

    @Test
    fun `지정한 개정의 저장된 라인과 비교하며 과거 발행본과 최신 초안을 섞지 않는다`() {
        val root = part("R")
        val child = part("C")
        val first = bom(root, line(child, quantity = "2"))
        assertThat(statuses(compare(first, cad(1, "C", "2")).expect(200)["item"])).containsExactly("C" to "MATCH")
        release(listOf(item("PART", root), item("PART", child), item("BOM", first)))
        val body = mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId)
        write(scope, "POST", "/boms/${first.id}/revisions", body, scope.editor, 201)
        val kept = line(child, quantity = "3") + ("lineKey" to first["lines"][0]["lineKey"].asText())
        val second = write(scope, "PUT", "/boms/${first.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to listOf(kept)))
        assertThat(second.revisionId).isNotEqualTo(first.revisionId)

        fun assertBoth() {
            val historical = compare(first, cad(1, "C", "2")).expect(200)["item"]
            val current = compare(second, cad(1, "C", "2")).expect(200)["item"]
            assertThat(historical["bomRevisionId"].asText()).isEqualTo(first.revisionId)
            assertThat(statuses(historical)).containsExactly("C" to "MATCH")
            assertThat(historical["rows"][0]["ebom"][0]["quantity"].asText()).isEqualTo("2")
            assertThat(current["bomRevisionId"].asText()).isEqualTo(second.revisionId)
            assertThat(statuses(current)).containsExactly("C" to "QUANTITY_DIFFERENCE")
            assertThat(current["rows"][0]["ebom"][0]["quantity"].asText()).isEqualTo("3")
        }
        assertBoth()
        release(listOf(item("BOM", second, first)))
        assertBoth()
    }

    @Test
    fun `품목에 새 반복이 생겨도 저장된 라인이 고정한 개정을 주고 같은 값의 라인을 합치지 않는다`() {
        val child = part("C")
        val root = bom(part("R"), line(child) + ("note" to "왼쪽"), line(child))
        val next = write(scope, "POST", "/parts/${child.id}/revisions", mapOf("change" to "NEW_ITERATION"), scope.editor, 201)
        assertThat(next.revisionId).isNotEqualTo(child.revisionId)

        val item = compare(root, cad(3, "c"), cad(2, "C")).expect(200)["item"]

        assertThat(statuses(item)).containsExactly("C" to "DUPLICATE")
        val group = item["rows"].single()
        assertThat(group["cad"].map { it["rowNumber"].asInt() to it["partNumber"].asText() }).containsExactly(2 to "C", 3 to "c")
        val lines = group["ebom"].toList()
        assertThat(lines.map { it["lineKey"].asText() }).containsExactlyInAnyOrderElementsOf(root["lines"].map { it["lineKey"].asText() })
        assertThat(lines.map { it["lineKey"].asText() }).doesNotHaveDuplicates()
        assertThat(lines.map { it["childPartRevisionId"].asText() }).containsOnly(child.revisionId)
        assertThat(lines.map { it["childPartIteration"].asInt() }).containsOnly(1)
        assertThat(lines.count { it["note"].isNull }).isEqualTo(1)
        assertThat(lines.count { it["note"].asText() == "왼쪽" }).isEqualTo(1)
    }

    @Test
    fun `없거나 다른 BOM이나 다른 범위의 개정은 404이며 최신본으로 대체하지 않는다`() {
        val root = bom(part("R"), line(part("C")))
        val other = bom(part("O"))
        val home = scope
        scope = newScope()
        val foreign = bom(part("F"))
        val foreignScope = scope
        scope = home
        val before = state(root)

        fun revision(id: String) = call("POST", path(root.id), scope.viewer, scope.version, request(id, cad(1, "C")))
        listOf(UUID.randomUUID().toString(), other.revisionId, foreign.revisionId, root.revisionId.uppercase(), "", "latest")
            .forEach { revision(it).expect(404, "NOT_FOUND") }

        val body = request(root.revisionId, cad(1, "C"))
        call("POST", path(UUID.randomUUID().toString()), scope.viewer, scope.version, body).expect(404, "NOT_FOUND")
        call("POST", path(foreign.id), scope.viewer, scope.version, request(foreign.revisionId, cad(1, "F"))).expect(404, "NOT_FOUND")
        call("POST", "${foreignScope.path}/boms/${root.id}/cad-comparison", foreignScope.viewer, foreignScope.version, body).expect(404, "NOT_FOUND")
        // 행이 잘못됐어도 소속을 먼저 판정한다.
        call("POST", path(foreign.id), scope.viewer, scope.version, request(foreign.revisionId, cad(1, "F", "x"))).expect(404, "NOT_FOUND")
        assertThat(state(root)).isEqualTo(before)
    }

    @Test
    fun `읽기 역할은 모두 되고 비로그인은 401, 비멤버와 해제된 멤버는 403이다`() {
        val root = bom(part("R"), line(part("C")))
        fun status(login: String?, quantity: String = "1") =
            call("POST", path(root.id), login, scope.version, request(root.revisionId, cad(1, "C", quantity)))

        listOf(scope.manager, scope.editor, scope.editor2, scope.approver, scope.viewer).forEach { status(it).expect(200) }
        status(null).expect(401, "UNAUTHENTICATED")
        status(scope.outsider).expect(403, "FORBIDDEN")
        status(scope.outsider, "x").expect(403, "FORBIDDEN")

        write(scope, "DELETE", "/members/${uid(scope.viewer)}", null, scope.manager)
        status(scope.viewer).expect(403, "FORBIDDEN")
    }

    @Test
    fun `If-Match가 없거나 형식이 틀리면 400이고 낡았거나 앞선 버전은 409이며 현재 버전으로는 그대로 읽는다`() {
        val root = bom(part("R"), line(part("C")))
        val shown = scope.version
        part("LATER")
        val current = scope.version
        assertThat(current).isEqualTo(shown + 1)
        val body = request(root.revisionId, cad(1, "C"))
        val before = state(root)
        fun send(version: Long?, login: String = scope.viewer, input: Any = body) = call("POST", path(root.id), login, version, input)

        rejected(send(null), "IF_MATCH_REQUIRED", "If-Match")
        listOf("$current", "*", "W/\"$current\"").forEach { header ->
            val response = mvc.perform(
                httpPost("/api/v1${path(root.id)}").header("X-Demo-User", scope.viewer).header("If-Match", header)
                    .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body)),
            ).andReturn().response
            rejected(PdmReply(response.status, mapper.readTree(response.contentAsByteArray), response), "IF_MATCH_INVALID", "If-Match")
        }
        val captured = sql.capture { listOf(shown, current + 1).forEach { send(it).expect(409, "STALE_VERSION") } }
        assertThat(captured.insertCount + captured.updateCount + captured.deleteCount).isZero()
        assertThat(captured.statements.filter { it.isForUpdate }).isEmpty()

        // 멤버 여부와 소속은 버전보다 먼저, 행 내용은 버전보다 나중에 판정한다.
        send(shown, scope.outsider).expect(403, "FORBIDDEN")
        send(shown, input = request(UUID.randomUUID().toString(), cad(1, "C"))).expect(404, "NOT_FOUND")
        send(shown, input = request(root.revisionId, cad(1, "C", "x"))).expect(409, "STALE_VERSION")

        // 성공해도 버전이 그대로라 같은 값으로 다시 읽을 수 있다.
        repeat(2) { assertThat(send(current).expect(200)["scopeVersion"].asLong()).isEqualTo(current) }
        assertThat(state(root)).isEqualTo(before)
    }

    @Test
    fun `MBOM은 비교하지 않는다`() {
        val root = part("R")
        val child = part("C")
        val ebom = bom(root, line(child))
        release(listOf(item("PART", root), item("PART", child), item("BOM", ebom)))
        val mbom = write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)

        rejected(compare(mbom, cad(1, "C")), "OUT_OF_RANGE", "usage")
        // 두 BOM의 ID와 개정을 섞어도 다른 쪽을 대신 읽지 않는다.
        call("POST", path(mbom.id), scope.viewer, scope.version, request(ebom.revisionId, cad(1, "C"))).expect(404, "NOT_FOUND")
    }

    @Test
    fun `잘못된 행이 하나라도 있으면 행 번호를 알리는 400이고 일부 결과를 주지 않는다`() {
        val root = bom(part("R"), line(part("C")))
        val before = state(root)
        val good = cad(2, "C")

        rejected(compare(root, good, cad(5, "D", "1e3")), "INVALID_FORMAT", "rows[1].quantity", "5행")
        rejected(compare(root, good, cad(5, "D", "0")), "OUT_OF_RANGE", "rows[1].quantity", "5행")
        rejected(compare(root, good, cad(5, " ")), "REQUIRED", "rows[1].partNumber", "5행")
        rejected(compare(root, good, cad(5, "D", "1", "u".repeat(33))), "OUT_OF_RANGE", "rows[1].unit", "5행")
        rejected(compare(root, good, cad(2, "D")), "DUPLICATE_VALUE", "rows[1].rowNumber", "2행")
        rejected(compare(root, good, cad(0, "D")), "OUT_OF_RANGE", "rows[1].rowNumber")
        rejected(compare(root), "REQUIRED", "rows")
        rejected(compare(root, *Array(2001) { cad(it + 1, "P$it") }), "OUT_OF_RANGE", "rows")
        rejected(compare(root, good, null), "REQUIRED", "rows[1]")

        fun raw(body: Map<String, Any?>) = call("POST", path(root.id), scope.viewer, scope.version, body).expect(400, "INVALID_INPUT")
        raw(mapOf("rows" to listOf(good)))
        raw(mapOf("bomRevisionId" to root.revisionId))
        raw(request(root.revisionId, good - "quantity"))
        raw(request(root.revisionId, good - "partNumber"))
        raw(request(root.revisionId, good - "rowNumber"))
        raw(request(root.revisionId, good + ("rowNumber" to "x")))
        assertThat(state(root)).isEqualTo(before)
    }

    @Test
    fun `행이 많아도 질의 수는 같다`() {
        fun selects(size: Int): Int {
            val children = List(size) { part("C$size-$it") }
            val root = bom(part("R$size"), *children.mapIndexed { index, child -> line(child, sortNo = index) }.toTypedArray())
            val rows = Array(size) { cad(it + 1, "C$size-$it") }
            return sql.capture {
                assertThat(statuses(compare(root, *rows).expect(200)["item"]).map { it.second }).hasSize(size).containsOnly("MATCH")
            }.selectCount
        }

        assertThat(selects(40)).isEqualTo(selects(2))
    }

    private fun path(bomId: String) = "${scope.path}/boms/$bomId/cad-comparison"

    private fun cad(rowNumber: Int, partNumber: String, quantity: String = "1", unit: String? = "EA"): Map<String, Any?> =
        mapOf("rowNumber" to rowNumber, "partNumber" to partNumber, "quantity" to quantity, "unit" to unit)

    private fun request(revisionId: String, vararg rows: Map<String, Any?>?): Map<String, Any?> =
        mapOf("bomRevisionId" to revisionId, "rows" to rows.toList())

    /** 마지막으로 받은 scopeVersion을 If-Match로 보낸다. */
    private fun compare(bom: JsonNode, vararg rows: Map<String, Any?>?): PdmReply =
        call("POST", path(bom.id), scope.viewer, scope.version, request(bom.revisionId, *rows))

    private fun statuses(item: JsonNode) = item["rows"].map { it["partNumber"].asText() to it["status"].asText() }

    private fun rejected(reply: PdmReply, code: String, field: String, message: String = "") {
        val error = reply.expect(400, "INVALID_INPUT")
        assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly(code to field)
        assertThat(error["violations"].single()["message"].asText()).contains(message)
        assertThat(error.has("item")).isFalse()
    }

    /** 버전, 감사, BOM 상세와 개정 이력, 행 수. */
    private fun state(bom: JsonNode): List<Any?> =
        listOf(get(scope, "/boms/${bom.id}"), get(scope, "/boms/${bom.id}/revisions"), get(scope, "/audit")) +
            listOf("pdm_part", "pdm_bom_view", "pdm_bom_revision", "pdm_bom_line", "core_revision")
                .map { jdbc.queryForObject("select count(*) from $it", Int::class.java) }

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
