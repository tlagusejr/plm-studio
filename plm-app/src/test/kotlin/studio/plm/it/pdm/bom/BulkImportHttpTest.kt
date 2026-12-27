package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.mock.web.MockMultipartFile
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.testkit.ImportWorkbook
import studio.plm.pdm.testkit.ImportWorkbook.Companion.number
import java.security.MessageDigest
import java.util.HexFormat
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** 품목·EBOM 엑셀 일괄 등록의 미리보기와 반영. 파일은 모두 합성 워크북이다. */
@PdmIntegrationTest
class BulkImportHttpTest : PdmFixture() {
    @Autowired private lateinit var jdbc: JdbcTemplate
    @Autowired private lateinit var tx: TransactionTemplate
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    private val JsonNode.id get() = this["id"].asText()
    private val JsonNode.rev get() = this["revision"]["revisionId"].asText()

    private fun part(number: String, login: String = scope.editor, description: String? = null): JsonNode =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to "이름 $number", "description" to description, "unit" to "EA"), login, 201)

    private fun bom(root: JsonNode, vararg lines: Map<String, Any?>): JsonNode {
        val created = write(scope, "POST", "/boms", mapOf("rootPartId" to root.id, "rootPartRevisionId" to root.rev), status = 201)
        return if (lines.isEmpty()) created else put(created.id, root.rev, *lines)
    }

    private fun put(bomId: String, rootRevisionId: String, vararg lines: Map<String, Any?>) =
        write(scope, "PUT", "/boms/$bomId", mapOf("rootPartRevisionId" to rootRevisionId, "lines" to lines.toList()))

    private fun line(child: JsonNode, sortNo: Int, childBom: JsonNode? = null, note: String? = null) = mapOf(
        "sortNo" to sortNo, "childPartId" to child.id, "childPartRevisionId" to child.rev, "childBomRevisionId" to childBom?.rev,
        "quantity" to "1.5", "unit" to "EA", "note" to note,
    )

    private fun revise(kind: String, target: JsonNode, body: Map<String, Any?> = emptyMap()) =
        write(scope, "POST", "/$kind/${target.id}/revisions", mapOf("change" to "NEW_ITERATION") + body, status = 201)

    private fun sha(bytes: ByteArray) = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun file(bytes: ByteArray) = MockMultipartFile("file", "합성.xlsx", null, bytes)

    private fun preview(bytes: ByteArray, login: String = scope.editor, path: String = scope.path) = upload("$path/import/preview", login, null, file(bytes))

    private fun commit(
        bytes: ByteArray,
        confirm: Boolean? = null,
        login: String = scope.editor,
        version: Long? = scope.version,
        hash: String = sha(bytes),
        path: String = scope.path,
    ): PdmReply = upload(
        "$path/import/commit", login, version, file(bytes),
        mapOf("previewSha256" to hash) + (confirm?.let { mapOf("confirmUpdates" to it.toString()) } ?: emptyMap()),
    )

    /** 성공하는 반영. 버전은 정확히 1 오른다. */
    private fun apply(bytes: ByteArray, confirm: Boolean? = null): JsonNode {
        val result = commit(bytes, confirm).expect(200)
        assertThat(result["scopeId"].asText()).isEqualTo(scope.id)
        assertThat(result["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        return result["summary"]
    }

    private fun detail(rootNumber: String): JsonNode {
        val id = get(scope, "/boms")["items"].single { it["rootPartNumber"].asText() == rootNumber }.id
        return get(scope, "/boms/$id")["item"]
    }

    private fun partOf(number: String) = get(scope, "/parts")["items"].single { it["number"].asText() == number }

    private fun counts(node: JsonNode) = listOf(node["created"].asInt(), node["updated"].asInt(), node["unchanged"].asInt())

    private fun summary(node: JsonNode) = listOf("parts", "boms", "lines").map { counts(node[it]) }

    private fun errors(node: JsonNode) = node["errors"].map { "${it["sheet"].asText()}!${it["row"].asInt()}:${it["column"].asText()}=${it["code"].asText()}" }

    private fun violations(node: JsonNode) = node["violations"].map { "${it["field"].asText()}=${it["code"].asText()}" }

    /** 범위의 자료가 한 글자도 바뀌지 않았는지 볼 때 쓴다. */
    private fun snapshot(): List<Any> = listOf(
        "select * from pdm_scope where id = ?",
        "select * from pdm_part where scope_id = ? order by id",
        "select r.* from pdm_part_revision r join pdm_part p on p.id = r.part_id where p.scope_id = ? order by r.id",
        "select * from pdm_bom_view where scope_id = ? order by id",
        "select r.* from pdm_bom_revision r join pdm_bom_view b on b.id = r.bom_id where b.scope_id = ? order by r.id",
        "select l.* from pdm_bom_line l join pdm_bom_revision r on r.id = l.bom_revision_id join pdm_bom_view b on b.id = r.bom_id where b.scope_id = ? order by l.id",
        "select id, action from core_audit_log where scope_id = ? order by id",
    ).map { jdbc.queryForList(it, scope.id) }

    private fun assertUnchanged(block: () -> Unit) {
        val before = snapshot()
        block()
        assertThat(snapshot()).isEqualTo(before)
    }

    private fun audits(action: String) = get(scope, "/audit")["items"].count { it["action"].asText() == action }

    @Test
    fun `IMPORT-01 양식은 읽기 권한으로 받고 채우면 그대로 올릴 수 있다`() {
        val reply = call("GET", "${scope.path}/import/template", scope.viewer)
        reply.expect(200)
        assertThat(reply.raw.contentType).isEqualTo("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        assertThat(reply.raw.getHeader("Content-Disposition")).contains("pdm-import-template.xlsx")
        assertThat(reply.raw.getHeader("Cache-Control")).isEqualTo("private, no-store")
        assertThat(violations(preview(reply.raw.contentAsByteArray).expect(400, "INVALID_INPUT"))).containsExactly("file=REQUIRED")

        call("GET", "${scope.path}/import/template", null).expect(401)
        call("GET", "${scope.path}/import/template", scope.outsider).expect(403)
        call("GET", "/pdm/scopes/00000000-0000-0000-0000-000000000000/import/template", scope.viewer).expect(404)
    }

    @Test
    fun `IMPORT-02 새 품목과 다단계 EBOM을 한 번에 만들고 하위 BOM을 고정한다`() {
        val bytes = ImportWorkbook(
            parts = listOf(listOf("a-1", "조립품", "설명", "SET"), listOf("B-1", "중간품", null, "EA"), listOf("001", "나사", null, "EA")),
            bom = listOf(listOf("A-1", "B-1", number("2"), "EA", "메모"), listOf("A-1", "001", "4", "EA"), listOf("b-1", "001", number("0.1"), "EA")),
        ).bytes()

        assertUnchanged {
            val preview = preview(bytes).expect(200)
            assertThat(preview["valid"].asBoolean()).isTrue()
            assertThat(preview["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(preview["fileSha256"].asText()).isEqualTo(sha(bytes))
            assertThat(summary(preview["summary"])).containsExactly(listOf(3, 0, 0), listOf(2, 0, 0), listOf(3, 0, 0))
            assertThat(preview["rows"].map { it["kind"].asText() }).hasSize(6).containsOnly("NEW")
            assertThat(preview["rows"][0]["before"].isNull).isTrue()
            assertThat(preview["rows"][0]["after"]["number"].asText()).isEqualTo("A-1")
            assertThat(preview["rows"][3]["after"]["note"].asText()).isEqualTo("메모")
        }

        val captured = sql.capture { assertThat(summary(apply(bytes))).containsExactly(listOf(3, 0, 0), listOf(2, 0, 0), listOf(3, 0, 0)) }
        val first = captured.transactions().first { statements -> statements.any { it.isInsert } }.first()
        assertThat(first.isForUpdate && first.touches("pdm_scope")).isTrue()

        val (a, b) = detail("A-1") to detail("B-1")
        assertThat(a["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(a["rootPartRevisionId"].asText()).isEqualTo(partOf("A-1").rev)
        assertThat(a["lines"].map { listOf(it["childPartNumber"].asText(), it["sortNo"].asInt(), it["quantity"].asText(), it["childBomRevisionId"].asText()) })
            .containsExactly(listOf("B-1", 10, "2", b.rev), listOf("001", 20, "4", "null"))
        assertThat(b["lines"].single()["quantity"].asText()).isEqualTo("0.1")
        assertThat(listOf("PART_CREATED", "PART_UPDATED", "BOM_CREATED", "BOM_UPDATED").map(::audits)).containsExactly(3, 0, 2, 0)

        assertUnchanged {
            assertThat(preview(bytes).expect(200)["valid"].asBoolean()).isTrue()
            assertThat(violations(commit(bytes).expect(400, "INVALID_INPUT"))).containsExactly("file=OUT_OF_RANGE")
        }
    }

    @Test
    fun `IMPORT-03 바뀐 값만 저장하고 파일에 없는 자료와 라인의 키·순서·고정 개정은 그대로다`() {
        val root = part("R-1")
        val pinned = part("C-1", description = "지우지 않음")
        val untouched = part("C-2")
        val other = part("X-1")
        val childBom = bom(pinned)
        val saved = bom(root, line(untouched, 7), line(pinned, 3, childBom, "기존 비고"))
        // 품목이 새 반복으로 올라가도 기존 BOM이 고정한 개정과 루트는 그대로여야 한다.
        revise("parts", root)
        revise("parts", pinned)
        fun rowsOf(table: String) = jdbc.queryForList("select * from $table order by id").associateBy { it["id"] }
        val auditsBefore = get(scope, "/audit")["items"].map { it.id }.toSet()
        val lineRows = rowsOf("pdm_bom_line")
        val otherRow = rowsOf("pdm_part_revision").getValue(other.rev)

        val bytes = ImportWorkbook(
            parts = listOf(listOf("C-1", "새 이름", null, "EA"), listOf("C-2", "이름 C-2", null, "EA"), listOf("N-1", "신규", null, "EA")),
            bom = listOf(listOf("R-1", "C-1", number("2.25"), "EA"), listOf("R-1", "N-1", number("3"), "EA")),
        ).bytes()
        val preview = preview(bytes).expect(200)
        assertThat(summary(preview["summary"])).containsExactly(listOf(1, 1, 1), listOf(0, 1, 0), listOf(1, 1, 0))
        val changed = preview["rows"].filter { it["kind"].asText() == "UPDATE" }
        assertThat(changed.map { mapper.convertValue(it["before"], Map::class.java) to mapper.convertValue(it["after"], Map::class.java) }).containsExactly(
            mapOf("number" to "C-1", "name" to "이름 C-1") to mapOf("number" to "C-1", "name" to "새 이름"),
            mapOf("parentNumber" to "R-1", "childNumber" to "C-1", "quantity" to "1.5") to mapOf("parentNumber" to "R-1", "childNumber" to "C-1", "quantity" to "2.25"),
        )

        assertUnchanged {
            assertThat(violations(commit(bytes).expect(400, "INVALID_INPUT"))).containsExactly("confirmUpdates=REQUIRED")
            assertThat(violations(commit(bytes, confirm = false).expect(400, "INVALID_INPUT"))).containsExactly("confirmUpdates=REQUIRED")
        }
        apply(bytes, confirm = true)

        assertThat(partOf("C-1")["name"].asText()).isEqualTo("새 이름")
        assertThat(partOf("C-1")["description"].asText()).isEqualTo("지우지 않음")
        val after = get(scope, "/boms/${saved.id}")["item"]
        assertThat(after.rev).isEqualTo(saved.rev)
        assertThat(after["rootPartRevisionId"].asText()).isEqualTo(root.rev)
        val before = saved["lines"].associateBy { it["childPartNumber"].asText() }
        assertThat(after["lines"].map { it["childPartNumber"].asText() }).containsExactly("C-1", "C-2", "N-1")
        listOf("lineKey", "sortNo", "childPartRevisionId", "childBomRevisionId", "note", "unit").forEach {
            assertThat(after["lines"][0][it]).describedAs(it).isEqualTo(before.getValue("C-1")[it])
        }
        assertThat(after["lines"][0]["quantity"].asText()).isEqualTo("2.25")
        assertThat(after["lines"][2]["sortNo"].asInt()).isEqualTo(17)
        // 건드리지 않은 행은 버전과 수정 시각까지 그대로다.
        val untouchedKey = before.getValue("C-2")["lineKey"].asText()
        val untouchedRow = lineRows.values.single { it["line_key"] == untouchedKey }
        assertThat(rowsOf("pdm_bom_line")[untouchedRow["id"]]).isEqualTo(untouchedRow)
        assertThat(rowsOf("pdm_part_revision")[other.rev]).isEqualTo(otherRow)
        assertThat(listOf("PART_UPDATED", "BOM_UPDATED").map(::audits)).containsExactly(1, 2)
        val audit = get(scope, "/audit")["items"].single { it.id !in auditsBefore && it["action"].asText() == "BOM_UPDATED" }
        assertThat(audit["beforeState"].asText()).startsWith("lines=2; C-1#3(quantity=1.5)")
        assertThat(audit["afterState"].asText()).startsWith("lines=3; C-1#3(quantity=2.25)").contains("N-1#17")
    }

    @Test
    fun `IMPORT-04 새 라인은 최신 개정을 고정하고 루트 개정이 같을 때만 하위 BOM을 고정한다`() {
        val same = part("S-1")
        val sameBom = bom(same)
        val moved = part("M-1")
        bom(moved)
        val latest = revise("parts", moved)

        apply(ImportWorkbook(parts = listOf(listOf("T-1", "상위", null, "EA")), bom = listOf(listOf("T-1", "S-1", "1", "EA"), listOf("T-1", "M-1", "1", "EA"))).bytes())

        val lines = detail("T-1")["lines"]
        assertThat(lines.map { it["childPartRevisionId"].asText() }).containsExactly(same.rev, latest.rev)
        assertThat(lines.map { it["childBomRevisionId"].asText() }).containsExactly(sameBom.rev, "null")
    }

    @Test
    fun `IMPORT-05 소유자가 아니면 미리보기는 행 오류이고 반영은 버전보다 먼저 403이지만 값이 같은 참조는 된다`() {
        val foreign = part("F-1", scope.editor2)
        val child = part("C-1", scope.editor2)
        val created = write(scope, "POST", "/boms", mapOf("rootPartId" to foreign.id, "rootPartRevisionId" to foreign.rev), scope.editor2, 201)
        write(scope, "PUT", "/boms/${created.id}", mapOf("rootPartRevisionId" to foreign.rev, "lines" to listOf(line(child, 1))), scope.editor2)

        val change = ImportWorkbook(parts = listOf(listOf("F-1", "바꿈", null, "EA")), bom = listOf(listOf("F-1", "C-1", "9", "EA"))).bytes()
        assertUnchanged {
            assertThat(errors(preview(change).expect(200))).containsExactly("품목!2:품번=FORBIDDEN", "BOM!2:모품번=FORBIDDEN")
            commit(change, confirm = true).expect(403, "FORBIDDEN")
            commit(change, confirm = true, version = 0).expect(403, "FORBIDDEN")
            commit(change, confirm = true, login = scope.manager).expect(403, "FORBIDDEN")
        }

        // 값이 같은 행은 참조로 쓰고, 남의 품목도 새 BOM의 자품목이 된다.
        apply(
            ImportWorkbook(
                parts = listOf(listOf("F-1", "이름 F-1", null, "EA"), listOf("N-1", "신규", null, "EA")),
                bom = listOf(listOf("F-1", "C-1", "1.5", "EA"), listOf("N-1", "F-1", "1", "EA")),
            ).bytes(),
        )
        assertThat(detail("N-1")["lines"].single()["childBomRevisionId"].asText()).isEqualTo(created.rev)
    }

    @Test
    fun `IMPORT-06 결재 중이거나 발행된 개정은 바꾸지 않고 참조만 한다`() {
        val root = part("R-1")
        val child = part("C-1")
        val rootBom = bom(root, line(child, 1))
        val items = listOf("PART" to root, "PART" to child, "BOM" to rootBom).map { (type, node) -> mapOf("entityType" to type, "entityId" to node.id, "toRevisionId" to node.rev) }
        val eco = write(scope, "POST", "/ecos", mapOf("number" to "ECO-1", "title" to "변경"), status = 201).id
        write(scope, "PUT", "/ecos/$eco", mapOf("title" to "변경", "items" to items))
        val approval = write(scope, "POST", "/ecos/$eco/submit", mapOf("approverIds" to listOf(uid(scope.approver))))["lastApprovalId"].asText()
        val change = ImportWorkbook(parts = listOf(listOf("R-1", "바꿈", null, "EA")), bom = listOf(listOf("R-1", "C-1", "9", "EA"))).bytes()
        val rejected = listOf("품목!2:품번=REVISION_NOT_EDITABLE", "BOM!2:모품번=REVISION_NOT_EDITABLE")

        fun check() = assertUnchanged {
            assertThat(errors(preview(change).expect(200))).isEqualTo(rejected)
            assertThat(violations(commit(change, confirm = true).expect(400, "INVALID_INPUT"))).isEqualTo(rejected)
        }
        check()
        scope.version = call("POST", "/approvals/$approval/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)["projectVersion"].asLong()
        assertThat(partOf("R-1")["revision"]["state"].asText()).isEqualTo("RELEASED")
        check()

        apply(ImportWorkbook(parts = listOf(listOf("N-1", "신규", null, "EA")), bom = listOf(listOf("N-1", "R-1", "1", "EA"))).bytes())
        assertThat(detail("N-1")["lines"].single()["childBomRevisionId"].asText()).isEqualTo(rootBom.rev)
    }

    @Test
    fun `IMPORT-07 행 오류를 엑셀 위치와 함께 모두 알리고 아무것도 저장하지 않는다`() {
        val twin = part("T-1")
        val root = part("R-1")
        bom(root, line(twin, 1), line(twin, 2, note = "둘째"))
        val bytes = ImportWorkbook(
            parts = listOf(
                listOf("품번", "이름", null, "EA"), listOf("N-1", null, null, "x".repeat(17)), listOf("N-2", "이름", "가".repeat(2001), "EA"),
                listOf("n-1", "중복", null, "EA"), listOf(number("7"), "숫자", null, "EA"),
            ),
            bom = listOf(
                listOf("N-1", "없음-1", "1", "EA"), listOf("N-1", "NONE", "1", "EA"), listOf("N-1", "N-2", "1,000", " "),
                listOf("R-1", "T-1", "5", "EA"), listOf("N-2", "T-1", "0", "EA"), listOf("N-2", "R-1", "1", "EA"), listOf("N-2", "R-1", "2", "EA"),
            ),
        ).bytes()
        val expected = listOf(
            "품목!2:품번=INVALID_FORMAT", "품목!3:이름=REQUIRED", "품목!3:단위=OUT_OF_RANGE", "품목!4:설명=OUT_OF_RANGE", "품목!5:품번=DUPLICATE_VALUE",
            "품목!6:품번=INVALID_FORMAT", "BOM!2:자품번=INVALID_FORMAT", "BOM!3:자품번=REFERENCE_NOT_FOUND", "BOM!4:수량=INVALID_FORMAT", "BOM!4:단위=REQUIRED",
            "BOM!5:자품번=DUPLICATE_VALUE", "BOM!6:수량=OUT_OF_RANGE", "BOM!8:자품번=DUPLICATE_VALUE",
        )

        assertUnchanged {
            val preview = preview(bytes).expect(200)
            assertThat(preview["valid"].asBoolean()).isFalse()
            assertThat(errors(preview)).containsExactlyInAnyOrderElementsOf(expected)
            assertThat(preview["rows"].map { it["row"].asInt() }).containsExactly(7)
            assertThat(violations(commit(bytes, confirm = true).expect(400, "INVALID_INPUT"))).containsExactlyInAnyOrderElementsOf(expected)
        }
        // 같은 자품번이 여러 번 있어도 값이 모두 같으면 참조로 본다.
        val rows = get(scope, "/boms")["items"].single().id
        put(rows, root.rev, line(twin, 1), line(twin, 2))
        assertThat(preview(ImportWorkbook(bom = listOf(listOf("R-1", "T-1", "1.5", "EA"))).bytes()).expect(200)["rows"].single()["kind"].asText()).isEqualTo("UNCHANGED")
    }

    @Test
    fun `IMPORT-08 직접·간접 순환과 기존 EBOM을 거치는 순환을 막는다`() {
        val a = part("A-1")
        val b = part("B-1")
        part("C-1")
        bom(a, line(b, 1))
        fun cycle(vararg pairs: Pair<String, String>) = ImportWorkbook(bom = pairs.map { listOf(it.first, it.second, "1", "EA") }).bytes()

        listOf(
            cycle("C-1" to "C-1") to listOf("BOM!2:자품번=COMPONENT_CYCLE"),
            cycle("B-1" to "A-1") to listOf("BOM!2:자품번=COMPONENT_CYCLE"),
            cycle("B-1" to "C-1", "C-1" to "A-1") to listOf("BOM!2:자품번=COMPONENT_CYCLE", "BOM!3:자품번=COMPONENT_CYCLE"),
        ).forEach { (bytes, expected) ->
            assertUnchanged {
                assertThat(errors(preview(bytes).expect(200))).isEqualTo(expected)
                assertThat(violations(commit(bytes).expect(409, "BOM_CYCLE"))).isEqualTo(expected)
            }
        }
        // 행 오류가 있으면 순환보다 먼저 400이다.
        commit(ImportWorkbook(bom = listOf(listOf("B-1", "A-1", "1", "EA"), listOf("B-1", "NONE", "1", "EA"))).bytes()).expect(400, "INVALID_INPUT")
        apply(cycle("B-1" to "C-1"))
    }

    @Test
    fun `IMPORT-09 파일·해시·헤더, 범위, 권한, 버전 순으로 확인한다`() {
        part("P-1")
        val good = ImportWorkbook(parts = listOf(listOf("N-1", "신규", null, "EA"))).bytes()
        val broken = "엑셀 아님".toByteArray()
        val missing = "/pdm/scopes/00000000-0000-0000-0000-000000000000"
        val admin = login(SystemRole.ADMIN)

        assertUnchanged {
            call("POST", "${scope.path}/import/preview", null).expect(401)
            call("POST", "${scope.path}/import/commit", null).expect(401)
            call("POST", "${scope.path}/import/preview", scope.editor).expect(400, "INVALID_INPUT")
            preview(broken, path = missing).expect(400, "INVALID_INPUT")
            preview(good, path = missing).expect(404, "NOT_FOUND")
            listOf(scope.outsider, scope.viewer, scope.approver, admin).forEach {
                preview(good, it).expect(403, "FORBIDDEN")
                commit(good, login = it, version = 0).expect(403, "FORBIDDEN")
            }
            assertThat(violations(commit(good, version = null).expect(400, "INVALID_INPUT"))).containsExactly("If-Match=IF_MATCH_REQUIRED")
            assertThat(violations(commit(good, hash = sha(broken), path = missing).expect(400, "INVALID_INPUT"))).containsExactly("previewSha256=INVALID_FORMAT")
            commit(broken, path = missing).expect(400, "INVALID_INPUT")
            commit(good, path = missing).expect(404, "NOT_FOUND")
            val rowError = ImportWorkbook(parts = listOf(listOf("N-1", null, null, "EA"))).bytes()
            commit(rowError, version = scope.version - 1).expect(409, "STALE_VERSION")
            assertThat(violations(preview(ByteArray(20 * 1024 * 1024 + 1)).expect(400, "INVALID_INPUT"))).containsExactly("file=FILE_TOO_LARGE")
        }
        assertThat(call("GET", "${scope.path}/import/template", admin).status).isEqualTo(200)
    }

    @Test
    fun `IMPORT-10 미리보기 뒤에 다른 쓰기가 있으면 409이고 다시 미리보면 반영된다`() {
        val target = part("P-1")
        val bytes = ImportWorkbook(parts = listOf(listOf("P-1", "엑셀", null, "EA"))).bytes()
        val seen = preview(bytes).expect(200)["scopeVersion"].asLong()
        write(scope, "PUT", "/parts/${target.id}", mapOf("name" to "화면", "unit" to "EA"))

        assertUnchanged { commit(bytes, confirm = true, version = seen).expect(409, "STALE_VERSION") }
        assertThat(preview(bytes).expect(200)["rows"].single()["before"]["name"].asText()).isEqualTo("화면")
        apply(bytes, confirm = true)
    }

    @Test
    fun `IMPORT-11 다른 쓰기가 범위를 잠그고 있으면 409 LOCK_CONFLICT다`() {
        val bytes = ImportWorkbook(parts = listOf(listOf("N-1", "신규", null, "EA"))).bytes()
        val (locked, release) = CountDownLatch(1) to CountDownLatch(1)
        val holder = thread {
            tx.execute {
                jdbc.queryForList("select id from pdm_scope where id = ? for update", scope.id)
                locked.countDown()
                release.await(20, TimeUnit.SECONDS)
            }
        }
        try {
            assertThat(locked.await(10, TimeUnit.SECONDS)).isTrue()
            commit(bytes).expect(409, "LOCK_CONFLICT")
        } finally {
            release.countDown()
            holder.join()
        }
        apply(bytes)
    }

    @Test
    fun `IMPORT-12 조회 수는 라인 수와 BOM 수에 따라 늘지 않는다`() {
        fun selects(size: Int): List<Int> {
            scope = newScope()
            apply(ImportWorkbook(parts = List(size + 1) { listOf("P-$it", "이름", null, "EA") }, bom = List(size) { listOf("P-0", "P-${it + 1}", "1", "EA") }).bytes())
            val change = ImportWorkbook(bom = List(size) { listOf("P-0", "P-${it + 1}", "2", "EA") }).bytes()
            val preview = sql.capture { preview(change).expect(200) }.selectCount
            return listOf(preview, sql.capture { commit(change, confirm = true).expect(200) }.selectCount)
        }

        assertThat(selects(30)).describedAs("미리보기, 반영").isEqualTo(selects(3))
    }

    private fun positions(node: JsonNode) = node["rows"].map { "${it["sheet"].asText()}!${it["row"].asInt()}=${it["kind"].asText()}" }

    @Test
    fun `IMPORT-13 순환인 행은 오류에만 있고 신규 행과 요약에서 빠진다`() {
        val root = part("ROOT")
        bom(root, line(part("N"), 1))
        val none = listOf(0, 0, 0)

        val single = ImportWorkbook(bom = listOf(listOf("N", "ROOT", "2", "EA"))).bytes()
        assertUnchanged {
            val preview = preview(single).expect(200)
            assertThat(preview["valid"].asBoolean()).isFalse()
            assertThat(errors(preview)).containsExactly("BOM!2:자품번=COMPONENT_CYCLE")
            assertThat(positions(preview)).isEmpty()
            assertThat(summary(preview["summary"])).containsExactly(none, none, none)
            assertThat(violations(commit(single).expect(409, "BOM_CYCLE"))).containsExactly("BOM!2:자품번=COMPONENT_CYCLE")
        }

        // 파일 안에서만 도는 새 품목은 품목 행만 남는다.
        val inFile = ImportWorkbook(
            parts = listOf(listOf("X", "새 품목", null, "EA"), listOf("Y", "새 품목", null, "EA")),
            bom = listOf(listOf("X", "Y", "1", "EA"), listOf("Y", "X", "1", "EA")),
        ).bytes()
        assertUnchanged {
            val preview = preview(inFile).expect(200)
            assertThat(errors(preview)).containsExactly("BOM!2:자품번=COMPONENT_CYCLE", "BOM!3:자품번=COMPONENT_CYCLE")
            assertThat(positions(preview)).containsExactly("품목!2=NEW", "품목!3=NEW")
            assertThat(summary(preview["summary"])).containsExactly(listOf(2, 0, 0), none, none)
            commit(inFile).expect(409, "BOM_CYCLE")
        }
    }

    @Test
    fun `IMPORT-14 순환과 섞인 정상 행만 세고 고친 파일은 같은 건수로 반영한다`() {
        val (a, b, p) = listOf("A", "B", "P").map(::part)
        val (q, r, u) = listOf("Q", "R", "U").map(::part)
        val (v, y, z) = listOf("V", "Y", "Z").map(::part)
        val pinned = bom(b)
        val saved = bom(a, line(b, 3, pinned, "고정"))
        revise("boms", pinned, mapOf("rootPartRevisionId" to b.rev))
        revise("parts", b)
        bom(p, line(q, 1))
        bom(r, line(p, 1))
        bom(u, line(q, 1))
        bom(v, line(u, 1))
        bom(y, line(z, 1))

        val parts = listOf(listOf("N", "신규", null, "EA"), listOf("Q", "새 이름", null, "EA"), listOf("A", "이름 A", null, "EA"))
        val bad = ImportWorkbook(
            parts,
            listOf(
                listOf("B", "A", "1", "EA"), listOf("A", "B", "1.5", "EA"), listOf("A", "N", "1", "EA"), // 순환, 순환이 된 기존 라인, 신규
                listOf("P", "Q", "1.5", "EA"), listOf("P", "R", "1", "EA"), // 불변, 순환
                listOf("U", "V", "1", "EA"), listOf("U", "Q", "3", "EA"), // 순환, 변경
                listOf("Z", "Y", "1", "EA"), listOf("Z", "N", "1", "EA"), // 새 BOM의 순환과 신규
            ),
        ).bytes()
        val cycles = listOf(2, 3, 6, 7, 9).map { "BOM!$it:자품번=COMPONENT_CYCLE" }
        // A와 U는 변경, P는 남은 행이 그대로라 불변, Z는 신규, 순환 행뿐인 B는 세지 않는다.
        val counted = listOf(listOf(1, 1, 1), listOf(1, 2, 1), listOf(2, 1, 1))
        assertUnchanged {
            val preview = preview(bad).expect(200)
            assertThat(preview["valid"].asBoolean()).isFalse()
            assertThat(errors(preview)).isEqualTo(cycles)
            assertThat(positions(preview))
                .containsExactly("품목!2=NEW", "품목!3=UPDATE", "품목!4=UNCHANGED", "BOM!4=NEW", "BOM!5=UNCHANGED", "BOM!8=UPDATE", "BOM!10=NEW")
            assertThat(summary(preview["summary"])).isEqualTo(counted)
            val update = preview["rows"].single { it["sheet"].asText() == "BOM" && it["kind"].asText() == "UPDATE" }
            assertThat(listOf(update["before"]["quantity"].asText(), update["after"]["quantity"].asText())).containsExactly("1.5", "3")
            assertThat(violations(commit(bad).expect(400, "INVALID_INPUT"))).containsExactly("confirmUpdates=REQUIRED")
            assertThat(violations(commit(bad, confirm = true).expect(409, "BOM_CYCLE"))).isEqualTo(cycles)
        }

        val fixed = ImportWorkbook(
            parts, listOf(listOf("A", "N", "1", "EA"), listOf("P", "Q", "1.5", "EA"), listOf("U", "Q", "3", "EA"), listOf("Z", "N", "1", "EA")),
        ).bytes()
        val preview = preview(fixed).expect(200)
        assertThat(preview["valid"].asBoolean()).isTrue()
        assertThat(summary(preview["summary"])).isEqualTo(counted)
        assertThat(summary(apply(fixed, confirm = true))).isEqualTo(counted)
        val lines = detail("A")["lines"]
        assertThat(lines[0]).isEqualTo(saved["lines"].single())
        assertThat(lines[0]["childBomRevisionId"].asText()).isEqualTo(pinned.rev)
        assertThat(lines.map { it["childPartNumber"].asText() }).containsExactly("B", "N")
        assertThat(detail("U")["lines"].single()["quantity"].asText()).isEqualTo("3")
    }

    @Test
    fun `IMPORT-15 다른 행 오류와 순환이 함께 있어도 남은 행으로 BOM을 나눈다`() {
        val foreign = part("F", scope.editor2)
        val child = part("C")
        listOf("D", "E").forEach { part(it) }
        val created = write(scope, "POST", "/boms", mapOf("rootPartId" to foreign.id, "rootPartRevisionId" to foreign.rev), scope.editor2, 201)
        write(scope, "PUT", "/boms/${created.id}", mapOf("rootPartRevisionId" to foreign.rev, "lines" to listOf(line(child, 1))), scope.editor2)
        val bytes = ImportWorkbook(
            bom = listOf(listOf("F", "C", "1.5", "EA"), listOf("F", "E", "1", "EA"), listOf("D", "D", "1", "EA"), listOf("D", "NONE", "1", "EA"), listOf("D", "C", "1", "EA")),
        ).bytes()

        assertUnchanged {
            val preview = preview(bytes).expect(200)
            assertThat(errors(preview)).containsExactly("BOM!3:모품번=FORBIDDEN", "BOM!4:자품번=COMPONENT_CYCLE", "BOM!5:자품번=REFERENCE_NOT_FOUND")
            assertThat(positions(preview)).containsExactly("BOM!2=UNCHANGED", "BOM!6=NEW")
            assertThat(summary(preview["summary"])).containsExactly(listOf(0, 0, 0), listOf(1, 0, 1), listOf(1, 0, 1))
            commit(bytes).expect(403, "FORBIDDEN")
        }
    }

    @Test
    fun `IMPORT-16 파일에 없는 기존 라인의 순환을 대신 알린 행도 빠진다`() {
        val (a, b) = listOf("A", "B").map(::part)
        listOf("N", "M").forEach { part(it) }
        bom(a, line(b, 1))
        val bytes = ImportWorkbook(bom = listOf(listOf("B", "A", "1", "EA"), listOf("A", "N", "1", "EA"), listOf("A", "M", "1", "EA"))).bytes()

        assertUnchanged {
            val preview = preview(bytes).expect(200)
            assertThat(errors(preview)).containsExactly("BOM!2:자품번=COMPONENT_CYCLE", "BOM!3:자품번=COMPONENT_CYCLE")
            assertThat(positions(preview)).containsExactly("BOM!4=NEW")
            assertThat(summary(preview["summary"])).containsExactly(listOf(0, 0, 0), listOf(0, 1, 0), listOf(1, 0, 0))
            commit(bytes).expect(409, "BOM_CYCLE")
        }
    }

    /** 기존 A→B를 그대로 두고 새 라인 A→C를 더하는 파일. C의 수량 셀만 [format]으로 적는다. */
    private fun quantityFile(format: String, quantity: String) = ImportWorkbook(
        parts = listOf(listOf("C", "새 품목", null, "EA")),
        bom = listOf(listOf("A", "B", "1.5", "EA"), listOf("A", "C", number(quantity, style = 1), "EA"), listOf("B", "C", "3", "EA")),
        styles = """<styleSheet xmlns="${ImportWorkbook.MAIN}"><numFmts><numFmt numFmtId="164" formatCode="${format.replace("\"", "&quot;")}"/></numFmts>""" +
            """<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>""",
    ).bytes()

    @Test
    fun `IMPORT-17 짧은 연도 서식의 수량은 미리보기에서 행 오류이고 반영은 정상 행까지 모두 막는다`() {
        val (a, b) = listOf("A", "B").map(::part)
        bom(a, line(b, 1))
        val expected = "BOM!3:수량=INVALID_FORMAT"

        listOf("[$-411]ge\"年\"", "e", "ee").forEach { format ->
            val bytes = quantityFile(format, "46024")
            assertUnchanged {
                val preview = preview(bytes).expect(200)
                assertThat(preview["valid"].asBoolean()).describedAs(format).isFalse()
                assertThat(errors(preview)).containsExactly(expected)
                assertThat(positions(preview)).containsExactly("품목!2=NEW", "BOM!2=UNCHANGED", "BOM!4=NEW")
                assertThat(violations(commit(bytes, confirm = true).expect(400, "INVALID_INPUT"))).containsExactly(expected)
            }
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(detail("A")["lines"].map { it["childPartNumber"].asText() }).containsExactly("B")
        }
    }

    @Test
    fun `IMPORT-18 일반·소수·지수·단위 서식의 수량은 그대로 저장한다`() {
        listOf(
            Triple("General", "46024", "46024"), Triple("0.00", "2.5", "2.5"), Triple("0.0E+00", "4.6024E4", "46024"), Triple("0 EA", "46024", "46024"), Triple("0\"e\"", "46024", "46024"),
        ).forEach { (format, written, stored) ->
            scope = newScope()
            val (a, b) = listOf("A", "B").map(::part)
            bom(a, line(b, 1))
            val bytes = quantityFile(format, written)

            assertThat(preview(bytes).expect(200)["valid"].asBoolean()).describedAs(format).isTrue()
            apply(bytes)
            assertThat(detail("A")["lines"].map { it["childPartNumber"].asText() to it["quantity"].asText() }).describedAs(format).containsExactly("B" to "1.5", "C" to stored)
        }
    }

    @Test
    fun `IMPORT-19 연호 기호 g만 있는 서식의 수량은 미리보기에서 행 오류이고 반영은 정상 행까지 모두 막는다`() {
        val (a, b) = listOf("A", "B").map(::part)
        bom(a, line(b, 1))
        val expected = "BOM!3:수량=INVALID_FORMAT"

        listOf("[$-411]g\"期\"", "g").forEach { format ->
            val bytes = quantityFile(format, "46024")
            assertUnchanged {
                val preview = preview(bytes).expect(200)
                assertThat(preview["valid"].asBoolean()).describedAs(format).isFalse()
                assertThat(errors(preview)).containsExactly(expected)
                assertThat(positions(preview)).containsExactly("품목!2=NEW", "BOM!2=UNCHANGED", "BOM!4=NEW")
                assertThat(violations(commit(bytes, confirm = true).expect(400, "INVALID_INPUT"))).containsExactly(expected)
            }
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(detail("A")["lines"].map { it["childPartNumber"].asText() }).containsExactly("B")
        }
    }

    @Test
    fun `IMPORT-20 단위와 따옴표로 쓴 g 서식의 수량은 그대로 저장한다`() {
        listOf(
            Triple("0.0 g", "2.5", "2.5"), Triple("#,##0 kg", "46024", "46024"), Triple("[$-411]\"g期\"0", "46024", "46024"), Triple("General g", "46024", "46024"),
        ).forEach { (format, written, stored) ->
            scope = newScope()
            val (a, b) = listOf("A", "B").map(::part)
            bom(a, line(b, 1))
            val bytes = quantityFile(format, written)

            assertThat(preview(bytes).expect(200)["valid"].asBoolean()).describedAs(format).isTrue()
            apply(bytes)
            assertThat(detail("A")["lines"].map { it["childPartNumber"].asText() to it["quantity"].asText() }).describedAs(format).containsExactly("B" to "1.5", "C" to stored)
        }
    }
}
