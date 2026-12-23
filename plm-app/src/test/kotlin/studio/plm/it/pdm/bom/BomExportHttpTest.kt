package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.TestPropertySource
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get as httpGet
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import java.util.UUID

@PdmIntegrationTest
// BOM-15가 101단 트리 조회까지 대조하므로 트리 설정만 올린다. 엑셀의 100단 상한은 설정과 무관하다.
@TestPropertySource(properties = ["plm.pdm.bom.max-tree-depth=200"])
class BomExportHttpTest(@Autowired private val jdbc: JdbcTemplate) : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    private val JsonNode.id: String get() = this["id"].asText()
    private val JsonNode.revisionId: String get() = this["revision"]["revisionId"].asText()

    private fun part(number: String, name: String = "품목 $number", unit: String = "EA"): JsonNode =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to name, "unit" to unit), scope.editor, 201)

    private fun line(child: JsonNode, quantity: String = "1", sortNo: Int = 1, childBom: JsonNode? = null, note: String? = null, unit: String = "EA") =
        mapOf(
            "sortNo" to sortNo,
            "childPartId" to child.id,
            "childPartRevisionId" to child.revisionId,
            "childBomRevisionId" to childBom?.revisionId,
            "quantity" to quantity,
            "unit" to unit,
            "note" to note,
        )

    /** BOM을 만들고 라인을 저장한 상세를 돌려준다. */
    private fun bom(root: JsonNode, vararg lines: Map<String, Any?>): JsonNode {
        val created = write(scope, "POST", "/boms", mapOf("rootPartId" to root.id, "rootPartRevisionId" to root.revisionId), scope.editor, 201)
        if (lines.isEmpty()) return created
        return write(scope, "PUT", "/boms/${created.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines.toList()), scope.editor)
    }

    private fun download(bomId: String, query: String = "", login: String? = scope.viewer, scopeId: String = scope.id): MockHttpServletResponse {
        val request = httpGet("/api/v1/pdm/scopes/$scopeId/boms/$bomId/export$query")
            .header("Accept", "$XLSX, application/json")
        login?.let { request.header("X-Demo-User", it) }
        return mvc.perform(request).andReturn().response
    }

    private fun rows(bomId: String, query: String = ""): List<List<String>> {
        val response = download(bomId, query)
        assertThat(response.status).describedAs(response.contentAsString).isEqualTo(200)
        return BomXlsxReader.rows(response.contentAsByteArray)
    }

    private fun MockHttpServletResponse.expectError(status: Int, code: String): JsonNode {
        assertThat(this.status).isEqualTo(status)
        assertThat(contentType).startsWith("application/json")
        assertThat(getHeader("Content-Disposition")).isNull()
        val json = mapper.readTree(contentAsByteArray)
        assertThat(json["code"].asText()).isEqualTo(code)
        return json
    }

    /** 트리 API가 주는 값만으로 기대 행을 만든다. 머리글은 제외한다. */
    private fun expectedFromTree(bomId: String, revisionId: String): List<List<String>> {
        val detail = get(scope, "/boms/$bomId?revisionId=$revisionId")["item"]
        val tree = get(scope, "/boms/$bomId/tree?revisionId=$revisionId")["item"]
        val rootRevision = get(scope, "/parts/${detail["rootPartId"].asText()}?revisionId=${detail["rootPartRevisionId"].asText()}")["item"]
        val numbers = mutableMapOf(emptyList<String>() to detail["rootPartNumber"].asText())
        val root = listOf(
            "0", "", "", detail["rootPartNumber"].asText(), detail["rootPartName"].asText(),
            "${rootRevision["revision"]["revisionLabel"].asText()}.${rootRevision["revision"]["iteration"].asInt()}",
            "1", "1", rootRevision["unit"].asText(), "", "Y",
        )
        return listOf(root) + tree["nodes"].map { node ->
            val path = node["path"].map { it.asText() }
            val line = node["line"]
            numbers[path] = line["childPartNumber"].asText()
            listOf(
                node["depth"].asText(),
                numbers.getValue(path.dropLast(1)),
                line["sortNo"].asText(),
                line["childPartNumber"].asText(),
                line["childPartName"].asText(),
                "${line["childPartRevisionLabel"].asText()}.${line["childPartIteration"].asInt()}",
                line["quantity"].asText(),
                node["totalQuantity"].asText(),
                line["unit"].asText(),
                if (line["note"].isNull) "" else line["note"].asText(),
                if (line["childBomRevisionId"].isNull) "N" else "Y",
            )
        }
    }

    @Test
    fun `BOM-13 내보낸 행은 트리와 같고 공유 조립품·소수 누계·단위를 경로마다 그대로 담는다`() {
        val root = part("X-100", "=루트 & <조립품>", "SET")
        val assembly = part("X-110", "+공유 조립품")
        val sub = part("X-120")
        val leaf = part("X-130", "_x0041_ 잎")
        val subBom = bom(sub, line(leaf, "123456789012.123456", note = "@note\n둘째 줄", unit = "kg"))
        val assemblyBom = bom(assembly, line(sub, "0.000003", childBom = subBom))
        val rootBom = bom(
            root,
            line(assembly, "7", sortNo = 20, childBom = assemblyBom),
            line(assembly, "1.500000", sortNo = 10, childBom = assemblyBom, note = "-1"),
        )

        val response = download(rootBom.id)

        assertThat(response.status).isEqualTo(200)
        assertThat(response.contentType).isEqualTo(XLSX)
        assertThat(response.getHeader("Content-Disposition")).isEqualTo("attachment; filename=\"X-100_BOM_A.1_IN_WORK.xlsx\"")
        assertThat(response.getHeader("X-Content-Type-Options")).isEqualTo("nosniff")
        assertThat(response.getHeader("Cache-Control")).isEqualTo("private, no-store")
        val rows = BomXlsxReader.rows(response.contentAsByteArray)
        assertThat(rows.first()).isEqualTo(BomXlsxReader.HEADER)
        assertThat(rows.drop(1)).containsExactlyElementsOf(expectedFromTree(rootBom.id, rootBom.revisionId))
        // 트리와 같은지만 보면 함께 틀릴 수 있으므로 값도 고정한다.
        assertThat(rows.drop(1).map { listOf(it[0], it[1], it[2], it[3], it[6], it[7], it[8], it[10]) }).containsExactly(
            listOf("0", "", "", "X-100", "1", "1", "SET", "Y"),
            listOf("1", "X-100", "10", "X-110", "1.5", "1.5", "EA", "Y"),
            listOf("2", "X-110", "1", "X-120", "0.000003", "0.0000045", "EA", "Y"),
            listOf("3", "X-120", "1", "X-130", "123456789012.123456", "555555.550554555552", "kg", "N"),
            listOf("1", "X-100", "20", "X-110", "7", "7", "EA", "Y"),
            listOf("2", "X-110", "1", "X-120", "0.000003", "0.000021", "EA", "Y"),
            listOf("3", "X-120", "1", "X-130", "123456789012.123456", "2592592.569254592576", "kg", "N"),
        )
        assertThat(rows[1][4]).isEqualTo("=루트 & <조립품>")
        assertThat(rows[4][9]).isEqualTo("@note\n둘째 줄")
        assertThat(download(rootBom.id).contentAsByteArray).isEqualTo(response.contentAsByteArray)
    }

    @Test
    fun `BOM-13 지정한 과거 개정은 고정한 하위 개정 그대로이고 생략하면 최신 개정이다`() {
        val root = part("H-100")
        val sub = part("H-110", "원래 조립품")
        val leaf = part("H-120", "원래 잎")
        val subBom = bom(sub, line(leaf, "2"))
        val rootBom = bom(root, line(sub, "3", childBom = subBom))
        val first = rootBom.revisionId
        val before = download(rootBom.id, "?revisionId=$first").contentAsByteArray

        // 하위 품목·하위 BOM·루트 BOM이 모두 새 반복을 만든다.
        write(scope, "POST", "/parts/${leaf.id}/revisions", mapOf("change" to "NEW_ITERATION"), scope.editor, 201)
        write(scope, "POST", "/parts/${sub.id}/revisions", mapOf("change" to "NEW_ITERATION"), scope.editor, 201)
        write(scope, "PUT", "/parts/${sub.id}", mapOf("name" to "바뀐 이름", "unit" to "EA"), scope.editor)
        val subNext = write(
            scope, "POST", "/boms/${subBom.id}/revisions",
            mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to sub.revisionId), scope.editor, 201,
        )
        write(scope, "PUT", "/boms/${subBom.id}", mapOf("rootPartRevisionId" to sub.revisionId, "lines" to listOf(line(leaf, "99"))), scope.editor)
        val second = write(
            scope, "POST", "/boms/${rootBom.id}/revisions",
            mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to root.revisionId), scope.editor, 201,
        )
        write(scope, "PUT", "/boms/${rootBom.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to listOf(line(sub, "5", childBom = subNext))), scope.editor)

        val pinned = rows(rootBom.id, "?revisionId=$first")
        assertThat(pinned.drop(1)).containsExactlyElementsOf(expectedFromTree(rootBom.id, first))
        assertThat(pinned.drop(2).map { listOf(it[3], it[5], it[6], it[7]) })
            .containsExactly(listOf("H-110", "A.1", "3", "3"), listOf("H-120", "A.1", "2", "6"))
        assertThat(pinned.drop(2).map { it[4] }).containsExactly("원래 조립품", "원래 잎")

        val latest = download(rootBom.id)
        assertThat(latest.getHeader("Content-Disposition")).contains("H-100_BOM_A.2_IN_WORK.xlsx")
        assertThat(BomXlsxReader.rows(latest.contentAsByteArray).drop(1))
            .containsExactlyElementsOf(expectedFromTree(rootBom.id, second.revisionId))
        assertThat(BomXlsxReader.rows(latest.contentAsByteArray).drop(2).map { it[7] }).containsExactly("5", "495")
        // 하위 BOM의 라인은 그 개정에 고정되므로 과거 루트 개정의 파일은 바이트까지 같다.
        assertThat(download(rootBom.id, "?revisionId=$first").contentAsByteArray).isEqualTo(before)
    }

    @Test
    fun `BOM-14 읽기 권한과 401·403·404를 트리와 같게 구분하고 지정 개정을 최신본으로 대체하지 않는다`() {
        val root = part("P-100")
        val rootBom = bom(root)
        val other = bom(part("P-200"))
        val otherScope = newScope()

        listOf(scope.viewer, scope.editor, scope.manager, scope.approver).forEach {
            assertThat(download(rootBom.id, login = it).status).isEqualTo(200)
        }
        download(rootBom.id, login = null).expectError(401, "UNAUTHENTICATED")
        download(rootBom.id, login = scope.outsider).expectError(403, "FORBIDDEN")
        download(UUID.randomUUID().toString(), login = scope.outsider).expectError(403, "FORBIDDEN")
        download(rootBom.id, scopeId = UUID.randomUUID().toString()).expectError(404, "NOT_FOUND")
        download(rootBom.id, scopeId = scope.id.uppercase()).expectError(404, "NOT_FOUND")
        download(rootBom.id, login = otherScope.viewer, scopeId = otherScope.id).expectError(404, "NOT_FOUND")
        download(rootBom.id.uppercase()).expectError(404, "NOT_FOUND")
        download(UUID.randomUUID().toString()).expectError(404, "NOT_FOUND")
        listOf("", UUID.randomUUID().toString(), rootBom.revisionId.uppercase(), other.revisionId, root.revisionId, "latest").forEach {
            download(rootBom.id, "?revisionId=$it").expectError(404, "NOT_FOUND")
        }
    }

    @Test
    fun `BOM-14 성공하거나 실패한 내보내기는 버전·감사·데이터를 바꾸지 않는다`() {
        val root = part("M-100")
        val leaf = part("M-110")
        val rootBom = bom(root, line(leaf, "2"))
        fun snapshot() = listOf(
            "pdm_scope", "pdm_part", "pdm_part_revision", "pdm_bom_view", "pdm_bom_revision", "pdm_bom_line", "core_revision", "core_audit_log",
        ).associateWith { table -> jdbc.queryForList("select * from $table order by id").map { it.toString() } }
        val before = snapshot()
        val mark = sql.mark()

        assertThat(download(rootBom.id).status).isEqualTo(200)
        download(rootBom.id, "?revisionId=${UUID.randomUUID()}").expectError(404, "NOT_FOUND")
        download(rootBom.id, login = scope.outsider).expectError(403, "FORBIDDEN")

        assertThat(sql.since(mark).statements).isNotEmpty().allSatisfy {
            assertThat(it.isSelect && !it.isForUpdate).describedAs(it.sql).isTrue()
        }
        assertThat(snapshot()).isEqualTo(before)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    @Test
    fun `BOM-15 전개 라인 5000개는 루트를 더한 5001행으로 내보내고 넘으면 400`() {
        val root = part("N-100")
        val sub = part("N-110")
        val leaf = part("N-120")
        val subBom = bom(sub, *Array(100) { line(leaf, sortNo = it) })
        // 49 × (1 + 100) + 51 = 5000
        val lines = List(49) { line(sub, sortNo = it, childBom = subBom) } + List(51) { line(leaf, sortNo = 100 + it) }
        val rootBom = bom(root, *lines.toTypedArray())

        assertThat(rows(rootBom.id)).hasSize(5002)

        write(
            scope, "PUT", "/boms/${rootBom.id}",
            mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines + line(leaf, sortNo = 999)), scope.editor,
        )
        val error = download(rootBom.id).expectError(400, "INVALID_INPUT")
        assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly("OUT_OF_RANGE" to "tree")
    }

    @Test
    fun `BOM-15 레벨 100까지 내보내고 101은 400이며 트리 API의 동작은 그대로다`() {
        val parts = List(102) { part("D-${1000 + it}") }
        // 아래부터 쌓는다. boms[i]의 전개 깊이는 101 - i다.
        var child: JsonNode? = null
        val boms = (100 downTo 0).map { index ->
            bom(parts[index], line(parts[index + 1], childBom = child)).also { child = it }
        }.reversed()

        val allowed = rows(boms[1].id)
        assertThat(allowed).hasSize(102)
        assertThat(allowed.last()[0]).isEqualTo("100")

        val error = download(boms[0].id).expectError(400, "INVALID_INPUT")
        assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly("OUT_OF_RANGE" to "tree")
        assertThat(get(scope, "/boms/${boms[0].id}/tree")["item"]["nodes"].size()).isEqualTo(101)
    }

    @Test
    fun `BOM-15 손상된 순환 데이터는 트리처럼 다시 펼치지 않고 끝난다`() {
        val a = part("C-100")
        val b = part("C-110")
        val c = part("C-120")
        val bomB = bom(b, line(c))
        val bomA = bom(a, line(b, childBom = bomB))
        // API가 막는 순환을 DB에 직접 만든다: B의 라인이 다시 A와 A의 BOM 개정을 가리킨다.
        assertThat(
            jdbc.update(
                "update pdm_bom_line set child_part_id = ?, child_part_revision_id = ?, child_bom_revision_id = ? where bom_revision_id = ?",
                a.id, a.revisionId, bomA.revisionId, bomB.revisionId,
            ),
        ).isEqualTo(1)

        val rows = rows(bomA.id)

        assertThat(rows.drop(1)).containsExactlyElementsOf(expectedFromTree(bomA.id, bomA.revisionId))
        assertThat(rows.drop(1).map { it[0] to it[3] }).containsExactly("0" to "C-100", "1" to "C-110", "2" to "C-100")
    }

    @Test
    fun `BOM-18 Accept가 XLSX뿐이어도 오류 본문은 JSON이다`() {
        val rootBom = bom(part("J-100"))
        fun only(bomId: String, login: String?, query: String = ""): MockHttpServletResponse {
            val request = httpGet("/api/v1/pdm/scopes/${scope.id}/boms/$bomId/export$query").header("Accept", XLSX)
            login?.let { request.header("X-Demo-User", it) }
            return mvc.perform(request).andReturn().response
        }

        assertThat(only(rootBom.id, scope.viewer).contentType).isEqualTo(XLSX)
        only(rootBom.id, null).expectError(401, "UNAUTHENTICATED")
        only(rootBom.id, scope.outsider).expectError(403, "FORBIDDEN")
        only(UUID.randomUUID().toString(), scope.viewer).expectError(404, "NOT_FOUND")
        only(rootBom.id, scope.viewer, "?revisionId=${UUID.randomUUID()}").expectError(404, "NOT_FOUND")
    }

    private companion object {
        const val XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    }
}
