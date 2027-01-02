package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** CAD 부품 목록 비교의 필수 사례(docs/pdm/required-cases.json의 CAD-01~03). 품번과 수량은 모두 지어낸 값이다. */
@PdmIntegrationTest
class RequiredCadComparisonHttpTest : BomTreeDepthFixture() {
    @Test
    fun `CAD-01 합성 목록의 차이를 확인해 새 반복을 고치면 모두 일치하고 과거 개정의 결과는 그대로다`() {
        val root = part("DEMO-FRAME")
        val plate = part("00120045")
        val bolt = part("DEMO-BOLT")
        val seal = part("DEMO-SEAL")
        val label = part("DEMO-LABEL")
        val cover = part("DEMO-COVER")
        val washer = part("DEMO-WASHER")
        val first = bom(
            root,
            line(plate, quantity = "2", sortNo = 10),
            line(bolt, quantity = "8", sortNo = 20),
            line(seal, quantity = "1500", sortNo = 30),
            line(label, sortNo = 40),
            line(washer, quantity = "8", sortNo = 50),
        )
        val exported = listOf(
            cad(2, "00120045", "2.000"), cad(3, "DEMO-BOLT", "6", "ea"), cad(4, "DEMO-SEAL", "1.5", "M"),
            cad(5, "DEMO-COVER"), cad(7, "DEMO-WASHER", "4"), cad(9, "DEMO-WASHER", "4"),
        )
        val before = state(first)
        val captured = sql.capture { compare(first, exported).expect(200) }
        assertThat(captured.insertCount + captured.updateCount + captured.deleteCount).isZero()
        assertThat(state(first)).isEqualTo(before)

        val reviewed = compare(first, exported).expect(200)["item"]
        val differences = listOf(
            "00120045" to "MATCH", "DEMO-BOLT" to "QUANTITY_DIFFERENCE", "DEMO-COVER" to "CAD_ONLY",
            "DEMO-LABEL" to "EBOM_ONLY", "DEMO-SEAL" to "UNIT_DIFFERENCE", "DEMO-WASHER" to "DUPLICATE",
        )
        assertThat(statuses(reviewed)).containsExactlyElementsOf(differences)
        // 단위를 환산하거나 반복된 행을 합치지 않고 파일의 행을 그대로 돌려준다.
        assertThat(rows(reviewed, "DEMO-SEAL")).containsExactly(Triple(4, "1.5", "M"))
        assertThat(rows(reviewed, "DEMO-WASHER")).containsExactly(Triple(7, "4", "EA"), Triple(9, "4", "EA"))

        // 비교는 BOM을 고치지 않는다. 사용자가 새 반복을 만들어 직접 고치고, 목록도 확인해 다시 내보낸다.
        val iteration = mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to root.revisionId)
        write(scope, "POST", "/boms/${first.id}/revisions", iteration, status = 201)
        fun key(index: Int) = "lineKey" to first["lines"][index]["lineKey"].asText()
        val second = write(
            scope, "PUT", "/boms/${first.id}",
            mapOf(
                "rootPartRevisionId" to root.revisionId,
                "lines" to listOf(
                    line(plate, quantity = "2", sortNo = 10) + key(0),
                    line(bolt, quantity = "6", sortNo = 20) + key(1),
                    line(cover, sortNo = 40),
                    line(washer, quantity = "8", sortNo = 50) + key(4),
                ),
            ),
        )
        assertThat(second.revisionId).isNotEqualTo(first.revisionId)
        val corrected = listOf(cad(2, "00120045", "2.000"), cad(3, "DEMO-BOLT", "6", "ea"), cad(4, "DEMO-COVER"), cad(5, "DEMO-WASHER", "8"))
        val matched = compare(second, corrected).expect(200)["item"]
        assertThat(matched["bomRevisionId"].asText()).isEqualTo(second.revisionId)
        assertThat(statuses(matched).map { it.second }).hasSize(4).containsOnly("MATCH")
        assertThat(compare(first, exported).expect(200)["item"]).isEqualTo(reviewed)
    }

    @Test
    fun `CAD-02 품번은 등록 품번과 같은 대문자 표준형으로 묶고 CAD 원본 행의 번호와 수량과 단위를 유지한다`() {
        // 품번은 저장할 때 대문자가 된다. 목록은 사용자가 등록한 표기 그대로일 수 있다.
        val clip = part("demo-clip-a")
        assertThat(clip["number"].asText()).isEqualTo("DEMO-CLIP-A")
        val root = bom(
            part("DEMO-CASE"),
            line(clip, quantity = "2", sortNo = 10), line(part("DEMO-NUT"), quantity = "5", sortNo = 20), line(part("0012"), sortNo = 30),
        )
        val before = state(root)

        val item = compare(
            root,
            listOf(cad(2, " demo-clip-a ", "2.0", "ea"), cad(3, "Demo-Nut", "2"), cad(4, "DEMO-NUT", "3"), cad(5, "12")),
        ).expect(200)["item"]

        // 대소문자만 다른 반복도 중복이며 합산하지 않는다. 앞자리 0은 계속 구분한다.
        assertThat(statuses(item)).containsExactly(
            "0012" to "EBOM_ONLY", "12" to "CAD_ONLY", "DEMO-CLIP-A" to "MATCH", "DEMO-NUT" to "DUPLICATE",
        )
        assertThat(rows(item, "DEMO-CLIP-A")).containsExactly(Triple(2, "2.0", "ea"))
        assertThat(rows(item, "DEMO-NUT")).containsExactly(Triple(3, "2", "EA"), Triple(4, "3", "EA"))
        fun originals(partNumber: String) =
            item["rows"].single { it["partNumber"].asText() == partNumber }["cad"].map { it["partNumber"].asText() }
        assertThat(originals("DEMO-CLIP-A")).containsExactly(" demo-clip-a ")
        assertThat(originals("DEMO-NUT")).containsExactly("Demo-Nut", "DEMO-NUT")
        assertThat(state(root)).isEqualTo(before)
    }

    @Test
    fun `CAD-03 낡은 버전과 다른 개정, MBOM, 잘못된 행, 비멤버는 일부 결과 없이 거절하고 아무것도 바꾸지 않는다`() {
        val root = part("DEMO-BASE")
        val child = part("DEMO-PIN")
        val ebom = bom(root, line(child))
        release(listOf(root, child).map { item("PART", it) } + item("BOM", ebom))
        val mbom = write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), status = 201)
        val shown = scope.version
        part("DEMO-LATER")
        val rows = listOf(cad(2, "DEMO-PIN"))
        val before = state(ebom)

        fun rejected(reply: PdmReply, status: Int, code: String) =
            assertThat(reply.expect(status, code).has("item")).isFalse()
        rejected(compare(ebom, rows, version = shown), 409, "STALE_VERSION")
        rejected(compare(ebom, rows, revisionId = UUID.randomUUID().toString()), 404, "NOT_FOUND")
        rejected(compare(ebom, rows, revisionId = mbom.revisionId), 404, "NOT_FOUND")
        rejected(compare(mbom, rows), 400, "INVALID_INPUT")
        rejected(compare(ebom, rows + cad(3, "DEMO-PIN", "1,000")), 400, "INVALID_INPUT")
        rejected(compare(ebom, rows, login = scope.outsider), 403, "FORBIDDEN")

        assertThat(state(ebom)).isEqualTo(before)
        // 현재 버전으로 사용자가 다시 요청하면 같은 목록을 그대로 쓸 수 있다.
        assertThat(statuses(compare(ebom, rows).expect(200)["item"])).containsExactly("DEMO-PIN" to "MATCH")
    }

    private fun cad(rowNumber: Int, partNumber: String, quantity: String = "1", unit: String? = "EA"): Map<String, Any?> =
        mapOf("rowNumber" to rowNumber, "partNumber" to partNumber, "quantity" to quantity, "unit" to unit)

    private fun compare(
        bom: JsonNode,
        rows: List<Map<String, Any?>>,
        revisionId: String = bom.revisionId,
        version: Long = scope.version,
        login: String = scope.viewer,
    ): PdmReply = call("POST", "${scope.path}/boms/${bom.id}/cad-comparison", login, version, mapOf("bomRevisionId" to revisionId, "rows" to rows))

    private fun statuses(item: JsonNode) = item["rows"].map { it["partNumber"].asText() to it["status"].asText() }

    private fun rows(item: JsonNode, partNumber: String) = item["rows"].single { it["partNumber"].asText() == partNumber }["cad"]
        .map { Triple(it["rowNumber"].asInt(), it["quantity"].asText(), it["unit"].asText()) }

    /** 범위 버전, BOM 상세와 개정 이력, 감사. */
    private fun state(bom: JsonNode): List<JsonNode> =
        listOf(get(scope, "/boms/${bom.id}"), get(scope, "/boms/${bom.id}/revisions"), get(scope, "/audit"))

    private fun item(type: String, target: JsonNode): Map<String, Any?> =
        mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to null, "toRevisionId" to target.revisionId)

    private fun release(items: List<Map<String, Any?>>) {
        val eco = write(scope, "POST", "/ecos", mapOf("number" to UUID.randomUUID().toString(), "title" to "발행"), status = 201).id
        write(scope, "PUT", "/ecos/$eco", mapOf("title" to "발행", "items" to items))
        val approval = write(scope, "POST", "/ecos/$eco/submit", mapOf("approverIds" to listOf(uid(scope.approver))))["lastApprovalId"].asText()
        val decided = call("POST", "/approvals/$approval/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }
}
