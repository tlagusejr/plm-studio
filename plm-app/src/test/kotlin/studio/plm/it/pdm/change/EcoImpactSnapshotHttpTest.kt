package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.node.ObjectNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.HttpMethod
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.it.pdm.bom.BomTreeDepthFixture
import java.util.UUID

/** 상신할 때 저장한 ECO 영향 근거의 HTTP 계약(#15). 품목·BOM을 실제 API로 만들고 발행한다. */
@PdmIntegrationTest
class EcoImpactSnapshotHttpTest : BomTreeDepthFixture() {
    @Autowired lateinit var jdbc: JdbcTemplate

    /** A를 쓰는 B, B를 쓰는 C. 모두 발행했다. */
    private inner class Shared {
        val a = part("A")
        val b = part("B")
        val c = part("C")
        val bomB = bom(b, line(a))
        val bomC = bom(c, line(b, bomB))

        init {
            release(listOf(a, b, c).map { "PART" to it } + listOf(bomB, bomC).map { "BOM" to it })
        }

        val nextA = revise("PART", a)
        val nextB = revise("BOM", bomB, root = b)

        /** A의 새 개정과 A의 수량을 바꾼 B의 새 개정을 담은 ECO. */
        val eco: String

        init {
            val changed = line(a, quantity = "3") + ("lineKey" to nextB["lines"].single()["lineKey"].asText())
            write(scope, "PUT", "/boms/${nextB.id}", mapOf("rootPartRevisionId" to b.revisionId, "lines" to listOf(changed)), scope.editor)
            eco = eco(item("PART", nextA, a), item("BOM", nextB, bomB))
        }
    }

    @Test
    fun `상신한 순간의 영향을 저장하고 뒤에 BOM이 바뀌어도 그대로 보여 준다`() {
        val shared = Shared()
        val approvalId = submit(shared.eco)

        // 상신 직후에는 조회 때 계산한 영향과 같다.
        val evidence = evidence(shared.eco, approvalId)
        assertThat(evidence["approvalId"].asText()).isEqualTo(approvalId)
        assertThat(evidence["ecoId"].asText()).isEqualTo(shared.eco)
        assertThat(evidence["submittedAt"].asText())
            .isEqualTo(call("GET", "/approvals/$approvalId", scope.approver).expect(200)["submittedAt"].asText())
        assertThat(evidence["impact"]).isEqualTo(get(scope, "/ecos/${shared.eco}/impact")["item"])
        val (part, bom) = evidence["impact"]["items"].toList()
        assertThat(paths(part)).containsExactly(listOf("B", "C"))
        assertThat(part["supersededBomRevisionIds"]).isEmpty()
        assertThat(part["target"]["name"].asText()).isEqualTo("품목 A")
        assertThat(part["target"]["to"]["state"].asText()).isEqualTo("IN_REVIEW")
        assertThat(bom["lineChanges"].single()["kinds"].map { it.asText() }).containsExactly("QUANTITY_CHANGED")
        assertThat(evidence["rootPartNames"].properties().associate { it.key to it.value.asText() })
            .isEqualTo(mapOf(shared.b.revisionId to "품목 B", shared.c.revisionId to "품목 C"))

        // B를 쓰는 D가 새로 발행돼 지금의 영향은 늘어난다.
        val d = part("D")
        release(listOf("PART" to d, "BOM" to bom(d, line(shared.b, shared.bomB))))
        assertThat(paths(get(scope, "/ecos/${shared.eco}/impact")["item"]["items"][0])).hasSize(2)
        assertThat(evidence(shared.eco, approvalId)).isEqualTo(evidence)

        // 이 ECO가 발행된 뒤에도 상신 당시의 상태 표시가 그대로다.
        approve(approvalId)
        assertThat(evidence(shared.eco, approvalId)).isEqualTo(evidence)
        assertThat(get(scope, "/ecos/${shared.eco}")["item"]["lastApprovalId"].asText()).isEqualTo(approvalId)
    }

    @Test
    fun `이전 개정을 통해 쓰는 상위와 최신이 아닌 개정 목록도 저장 당시 값이다`() {
        val shared = Shared()
        // B의 2번 개정이 발행되고 C는 1번을 고정한 채 남는다.
        val change = eco(item("PART", shared.nextA, shared.a))
        release(listOf("BOM" to shared.nextB), mapOf(shared.bomB.id to shared.bomB))
        val approvalId = submit(change)

        val before = evidence(change, approvalId)
        val item = before["impact"]["items"].single()
        assertThat(paths(item)).containsExactlyInAnyOrder(listOf("B"), listOf("B", "C"))
        assertThat(item["supersededBomRevisionIds"].map { it.asText() }).containsExactly(shared.bomB.revisionId)

        // C가 2번으로 갱신되면 지금은 이전 개정을 거치지 않지만 근거는 그대로다.
        val nextC = revise("BOM", shared.bomC, root = shared.c)
        write(scope, "PUT", "/boms/${nextC.id}", mapOf("rootPartRevisionId" to shared.c.revisionId, "lines" to listOf(line(shared.b, shared.nextB))), scope.editor)
        release(listOf("BOM" to nextC), mapOf(shared.bomC.id to shared.bomC))
        assertThat(get(scope, "/ecos/$change/impact")["item"]["items"].single()["supersededBomRevisionIds"]).isEmpty()
        assertThat(evidence(change, approvalId)).isEqualTo(before)
    }

    @Test
    fun `반려하거나 회수한 뒤 다시 상신하면 새 근거를 더하고 이전 근거를 남긴다`() {
        val shared = Shared()
        val first = submit(shared.eco)
        val firstEvidence = evidence(shared.eco, first)
        decide(first, "reject", scope.approver, mapOf("comment" to "다시 확인"))

        write(scope, "PUT", "/ecos/${shared.eco}", mapOf("title" to "변경", "items" to listOf(item("PART", shared.nextA, shared.a))), scope.editor)
        val second = submit(shared.eco)
        assertThat(evidence(shared.eco, second)["impact"]["items"]).hasSize(1)
        decide(second, "withdraw", scope.editor, emptyMap<String, Any>())
        val third = submit(shared.eco)

        assertThat(setOf(first, second, third)).hasSize(3)
        assertThat(rows(shared.eco)).isEqualTo(3)
        assertThat(firstEvidence["impact"]["items"]).hasSize(2)
        assertThat(evidence(shared.eco, first)).isEqualTo(firstEvidence)
    }

    @Test
    fun `상신이 실패하면 근거와 결재와 감사가 모두 남지 않는다`() {
        val shared = Shared()
        fun counts() = listOf("pdm_eco_impact", "core_approval_request", "core_approval_step", "core_audit_log").map { table ->
            jdbc.queryForObject("select count(*) from $table", Int::class.java)
        }
        val before = counts()

        submitReply(shared.eco, scope.viewer).expect(400, "INVALID_INPUT")
        submitReply(shared.eco, scope.editor).expect(400, "INVALID_INPUT")
        submitReply(shared.eco, scope.approver, version = scope.version - 1).expect(409, "STALE_VERSION")
        assertThat(counts()).isEqualTo(before)

        // 근거를 저장하지 못해도 상신 전체를 되돌린다.
        jdbc.execute("alter table pdm_eco_impact add constraint ck_test_reject check (eco_id <> '${shared.eco}')")
        try {
            assertThat(submitReply(shared.eco, scope.approver).status).isGreaterThanOrEqualTo(400)
        } finally {
            jdbc.execute("alter table pdm_eco_impact drop constraint ck_test_reject")
        }
        assertThat(counts()).isEqualTo(before)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/ecos/${shared.eco}")["item"]["status"].asText()).isEqualTo("DRAFT")
        submit(shared.eco)
    }

    @Test
    fun `같은 버전으로 동시에 상신하면 한 건만 성공하고 근거도 한 건이다`() {
        val shared = Shared()

        val replies = race({ submitReply(shared.eco, scope.approver) }, { submitReply(shared.eco, scope.approver) }).sortedBy { it.status }

        replies[0].expect(200)
        replies[1].expect(409, "STALE_VERSION")
        assertThat(rows(shared.eco)).isEqualTo(1)
    }

    @Test
    fun `멤버와 ADMIN만 읽고 다른 범위나 다른 ECO의 결재는 404이며 바꾸는 경로가 없다`() {
        val shared = Shared()
        val approvalId = submit(shared.eco)
        val other = eco(item("PART", part("Z")))
        val otherApproval = submit(other)
        fun path(ecoId: String, approval: String) = "/ecos/$ecoId/approvals/$approval/impact"
        val own = scope.path + path(shared.eco, approvalId)

        listOf(scope.viewer, scope.approver2, scope.manager, login(SystemRole.ADMIN)).forEach { call("GET", own, it).expect(200) }
        call("GET", own, scope.outsider).expect(403, "FORBIDDEN")
        val missing = UUID.randomUUID().toString()
        listOf(shared.eco to otherApproval, other to approvalId, shared.eco to missing, missing to approvalId, shared.eco to approvalId.uppercase())
            .forEach { (ecoId, approval) -> call("GET", scope.path + path(ecoId, approval), scope.viewer).expect(404, "NOT_FOUND") }

        listOf(HttpMethod.PUT, HttpMethod.POST, HttpMethod.PATCH, HttpMethod.DELETE).forEach {
            assertThat(call(it.name(), own, scope.editor, scope.version, emptyMap<String, Any>()).status).isEqualTo(405)
        }

        val first = scope
        scope = newScope()
        assertThat(call("GET", scope.path + path(shared.eco, approvalId), scope.viewer).status).isEqualTo(404)
        val foreign = eco(item("PART", part("Y")))
        call("GET", scope.path + path(foreign, approvalId), scope.viewer).expect(404, "NOT_FOUND")
        call("GET", first.path + path(shared.eco, approvalId), scope.viewer).expect(403, "FORBIDDEN")
    }

    @Test
    fun `근거를 저장하기 전에 상신한 결재는 근거 없음으로 조회되고 결재할 수 있다`() {
        val shared = Shared()
        val approvalId = submit(shared.eco)
        jdbc.update("delete from pdm_eco_impact where approval_id = ?", approvalId)

        val evidence = evidence(shared.eco, approvalId)
        assertThat(evidence["approvalId"].asText()).isEqualTo(approvalId)
        assertThat(evidence["impact"].isNull).isTrue()
        assertThat(evidence["rootPartNames"].isNull).isTrue()
        approve(approvalId)
        assertThat(evidence(shared.eco, approvalId)["impact"].isNull).isTrue()
    }

    @Test
    fun `이미 저장된 형식 1의 근거를 계속 읽는다`() {
        val shared = Shared()
        val approvalId = submit(shared.eco)
        // 이 문자열은 고치지 않는다. 읽지 못하게 됐다면 응답 타입의 변경이 저장된 근거를 깨뜨린 것이다.
        val stored = """
            {"impact": {"ecoId": "eco-1", "partial": true, "items": [
              {"target": {"entityType": "PART", "entityId": "p-1", "number": "A", "name": "품목 A", "usage": null,
                "from": {"revisionId": "r-1", "revisionLabel": "A", "iteration": 1, "state": "RELEASED"},
                "to": {"revisionId": "r-2", "revisionLabel": "B", "iteration": 1, "state": "IN_REVIEW"}},
               "status": "PARTIAL", "supersededBomRevisionIds": ["br-1"], "lineChanges": null,
               "usedIn": [{"steps": [{"bomId": "b-1", "bomRevisionId": "br-1", "usage": "EBOM", "revisionLabel": "A", "iteration": 1,
                 "state": "RELEASED", "rootPartId": "p-2", "rootPartNumber": "B", "rootPartRevisionId": "r-3", "lineKey": "k-1", "quantity": "2"}]}]},
              {"target": {"entityType": "BOM", "entityId": "b-1", "number": "B", "name": "품목 B", "usage": "EBOM", "from": null,
                "to": {"revisionId": "br-2", "revisionLabel": "B", "iteration": 1, "state": "IN_REVIEW"}},
               "status": "CALCULATED", "usedIn": null, "supersededBomRevisionIds": null,
               "lineChanges": [{"lineKey": "k-1", "kinds": ["ADDED"], "before": null,
                 "after": {"lineKey": "k-1", "sortNo": 1, "childPartId": "p-1", "childPartNumber": "A", "childPartName": "품목 A",
                   "childPartRevisionId": "r-1", "childPartRevisionLabel": "A", "childPartIteration": 1, "childBomId": null,
                   "childBomRevisionId": null, "childBomUsage": null, "quantity": "2", "unit": "EA", "note": null}}]}]},
             "rootPartNames": {"r-3": "품목 B"}}
        """.trimIndent()
        jdbc.update("update pdm_eco_impact set content = ? where approval_id = ?", stored, approvalId)

        val evidence = evidence(shared.eco, approvalId)

        val expected = mapper.readTree(stored)
        assertThat(evidence["approvalId"].asText()).isEqualTo(approvalId)
        assertThat(evidence["ecoId"].asText()).isEqualTo(shared.eco)
        // 형식 1의 모든 필수 필드와 값·배열 크기는 빠짐없이 일치해야 하며, 추후 허용된 선택 필드가 추가돼도 v1 필드는 깨지지 않는다.
        assertMatchesV1(evidence["impact"], expected["impact"], "impact")
        assertThat(evidence["rootPartNames"]).isEqualTo(expected["rootPartNames"])
    }

    @Test
    fun `하위 BOM의 개정 이름을 근거에 남기고 이름이 없던 예전 근거는 없는 채로 읽는다`() {
        val shared = Shared()
        release(listOf("BOM" to shared.nextB), mapOf(shared.bomB.id to shared.bomB))
        val nextC = revise("BOM", shared.bomC, root = shared.c)
        val switched = line(shared.b, shared.nextB) + ("lineKey" to nextC["lines"].single()["lineKey"].asText())
        write(scope, "PUT", "/boms/${nextC.id}", mapOf("rootPartRevisionId" to shared.c.revisionId, "lines" to listOf(switched)), scope.editor)
        val change = eco(item("BOM", nextC, shared.bomC))
        val approvalId = submit(change)
        fun sides() = evidence(change, approvalId)["impact"]["items"].single()["lineChanges"].single().let { listOf(it["before"], it["after"]) }

        assertThat(sides().map { it["childBomRevisionLabel"].asText() to it["childBomIteration"].asInt() }).containsExactly("A" to 1, "B" to 1)

        // 두 필드를 더하기 전에 저장한 근거의 모양이다.
        val content = mapper.readTree(jdbc.queryForObject("select content from pdm_eco_impact where approval_id = ?", String::class.java, approvalId))
        content.findParents("childBomRevisionLabel").forEach { (it as ObjectNode).remove(listOf("childBomRevisionLabel", "childBomIteration")) }
        jdbc.update("update pdm_eco_impact set content = ? where approval_id = ?", mapper.writeValueAsString(content), approvalId)
        assertThat(evidence(change, approvalId)["impact"]).isEqualTo(content["impact"])
        assertThat(sides().map { it["childBomRevisionId"].asText() }).containsExactly(shared.bomB.revisionId, shared.nextB.revisionId)
        assertThat(sides()).noneMatch { it.has("childBomRevisionLabel") || it.has("childBomIteration") }
    }

    @Test
    fun `상신한 뒤 대상의 이름을 바꿔도 근거에는 저장 당시 이름이 남는다`() {
        val document = write(scope, "POST", "/documents", mapOf("number" to "DOC", "title" to "도면"), scope.editor, 201)
        val change = eco(item("DOCUMENT", document))
        val approvalId = submit(change)
        decide(approvalId, "reject", scope.approver, mapOf("comment" to "제목 수정"))
        write(scope, "PUT", "/documents/${document.id}", mapOf("title" to "바뀐 도면"), scope.editor)

        assertThat(get(scope, "/ecos/$change")["item"]["items"].single()["name"].asText()).isEqualTo("바뀐 도면")
        assertThat(evidence(change, approvalId)["impact"]["items"].single()["target"]["name"].asText()).isEqualTo("도면")
    }

    @Test
    fun `상한에 걸려도 상신하고 일부만 계산됐음을 남긴다`() {
        // 한 단에 품목을 두 번씩 넣어 단마다 경로를 두 배로 만든다.
        val leaf = part("L")
        val roots = List(13) { part("T-${10 + it}") }
        val boms = mutableListOf<JsonNode>()
        roots.forEachIndexed { index, root ->
            val child = if (index == 0) leaf else roots[index - 1]
            boms.add(bom(root, line(child, boms.lastOrNull(), sortNo = 1), line(child, boms.lastOrNull(), sortNo = 2)))
        }
        release((roots + listOf(leaf)).map { "PART" to it } + boms.map { "BOM" to it })
        val change = eco(item("PART", revise("PART", leaf), leaf))

        val approvalId = submit(change)

        val impact = evidence(change, approvalId)["impact"]
        assertThat(impact["partial"].asBoolean()).isTrue()
        assertThat(impact["items"].single()["status"].asText()).isEqualTo("PARTIAL")
        assertThat(impact).isEqualTo(get(scope, "/ecos/$change/impact")["item"])
        // TEXT(64KB)로는 담지 못하는 크기다.
        assertThat(jdbc.queryForObject("select char_length(content) from pdm_eco_impact where approval_id = ?", Long::class.java, approvalId))
            .isGreaterThan(1_000_000)
    }

    private fun evidence(ecoId: String, approvalId: String): JsonNode = get(scope, "/ecos/$ecoId/approvals/$approvalId/impact")["item"]

    /** [expected]에 있는 모든 v1 필드와 타입·값·배열 순서를 그대로 재귀 검증한다. */
    private fun assertMatchesV1(actual: JsonNode, expected: JsonNode, path: String) {
        when {
            expected.isObject -> {
                assertThat(actual.isObject).describedAs(path).isTrue()
                expected.properties().forEach { (field, expectedValue) ->
                    assertThat(actual.has(field)).describedAs("$path.$field").isTrue()
                    assertMatchesV1(actual.get(field), expectedValue, "$path.$field")
                }
            }
            expected.isArray -> {
                assertThat(actual.isArray).describedAs(path).isTrue()
                assertThat(actual.size()).describedAs(path).isEqualTo(expected.size())
                for (i in 0 until expected.size()) {
                    assertMatchesV1(actual[i], expected[i], "$path[$i]")
                }
            }
            else -> assertThat(actual).describedAs(path).isEqualTo(expected)
        }
    }

    private fun paths(item: JsonNode): List<List<String>> = item["usedIn"].map { path -> path["steps"].map { it["rootPartNumber"].asText() } }

    private fun rows(ecoId: String): Int = jdbc.queryForObject("select count(*) from pdm_eco_impact where eco_id = ?", Int::class.java, ecoId)!!

    private fun item(type: String, target: JsonNode, from: JsonNode? = null) =
        mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to from?.revisionId, "toRevisionId" to target.revisionId)

    /** 대상을 저장한 ECO 초안의 ID. */
    private fun eco(vararg items: Map<String, Any?>): String {
        val id = write(scope, "POST", "/ecos", mapOf("number" to "ECO-${UUID.randomUUID().toString().take(8)}", "title" to "변경"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items.toList()), scope.editor)
        return id
    }

    private fun submit(ecoId: String): String =
        write(scope, "POST", "/ecos/$ecoId/submit", mapOf("approverIds" to listOf(uid(scope.approver))), scope.editor)["lastApprovalId"].asText()

    private fun submitReply(ecoId: String, approver: String, version: Long = scope.version): PdmReply =
        call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, version, mapOf("approverIds" to listOf(uid(approver))))

    private fun decide(approvalId: String, decision: String, login: String, body: Any) {
        scope.version = call("POST", "/approvals/$approvalId/$decision", login, scope.version, body).expect(200)["projectVersion"].asLong()
    }

    private fun approve(approvalId: String) = decide(approvalId, "approve", scope.approver, emptyMap<String, Any>())

    /** [previous]는 대상 ID → 직전 발행본이다. */
    private fun release(targets: List<Pair<String, JsonNode>>, previous: Map<String, JsonNode> = emptyMap()) =
        approve(submit(eco(*targets.map { (type, target) -> item(type, target, previous[target.id]) }.toTypedArray())))

    private fun revise(type: String, released: JsonNode, root: JsonNode? = null): JsonNode {
        val path = if (type == "BOM") "boms" else "parts"
        val body = mapOf("change" to "NEW_REVISION") + if (root == null) emptyMap() else mapOf("rootPartRevisionId" to root.revisionId)
        return write(scope, "POST", "/$path/${released.id}/revisions", body, scope.editor, 201)
    }
}
