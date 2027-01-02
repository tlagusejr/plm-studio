package studio.plm.it.pdm

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import java.util.UUID

/** BOM과 ECO 목록의 쪽 조회. 전체 목록과 같은 대상·내용이고, 감춘 ECO는 건수로도 드러나지 않는다. */
@PdmIntegrationTest
class PdmChangeListPageHttpTest : PdmFixture() {
    @Autowired lateinit var jdbc: JdbcTemplate
    private lateinit var scope: Scope

    private class Target(val type: String, val id: String, val revisionId: String)

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @ParameterizedTest
    @ValueSource(strings = ["boms", "ecos"])
    fun `쪽을 이으면 전체 목록과 같고 page가 없으면 기존 응답 그대로다`(kind: String) {
        listOf("L3", "L1", "L5", "L2", "L4").forEach { if (kind == "boms") bom(it) else eco(it) }
        val pages = (0..2).map { get(scope, "/$kind?page=$it&size=2") }
        val full = get(scope, "/$kind?size=2")

        assertThat(pages.map { it["items"].size() }).containsExactly(2, 2, 1)
        assertThat(pages.flatMap { it["items"].toList() }).isEqualTo(full["items"].toList())
        pages.forEach {
            assertThat(it["totalItems"].asLong()).isEqualTo(5)
            assertThat(it["totalPages"].asInt()).isEqualTo(3)
            assertThat(it["scopeVersion"].asLong()).isEqualTo(scope.version)
        }
        assertThat(full.fieldNames().asSequence().toList()).containsExactlyInAnyOrder("scopeVersion", "items")
        val beyond = get(scope, "/$kind?page=9&size=2")
        assertThat(beyond["items"]).isEmpty()
        assertThat(beyond["totalItems"].asLong()).isEqualTo(5)
    }

    @ParameterizedTest
    @ValueSource(strings = ["boms", "ecos"])
    fun `잘못된 쪽은 400이고 권한이 없으면 건수도 주지 않는다`(kind: String) {
        listOf("page=-1", "page=1000001", "page=0&size=0", "page=0&size=201", "page=x").forEach {
            call("GET", "${scope.path}/$kind?$it", scope.viewer).expect(400, "INVALID_INPUT")
        }
        call("GET", "${scope.path}/$kind?page=0", null).expect(401)
        call("GET", "${scope.path}/$kind?page=0", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "/pdm/scopes/missing/$kind?page=0", scope.viewer).expect(404, "NOT_FOUND")
    }

    @Test
    fun `BOM 검색은 모든 쪽에서 품번과 이름과 ID를 글자 그대로 찾는다`() {
        (1..3).forEach { bom("Q-$it") }
        val special = bom("Q-9", "100% Needle_A")
        bom("Q-8", "100X NeedleXA")

        assertThat(ids(search(" needle_a "))).containsExactly(special.id)
        assertThat(ids(search("q-9"))).containsExactly(special.id)
        assertThat(ids(search(special.id.uppercase()))).containsExactly(special.id)
        assertThat(search("q-", size = 2)["totalItems"].asLong()).isEqualTo(5)
        assertThat(search("없는 값")["totalItems"].asLong()).isZero()
    }

    @Test
    fun `BOM 쪽도 용도와 루트 품목으로 거르고 MBOM 원본을 함께 준다`() {
        val source = bom("M-1")
        val other = bom("M-2")
        release("ECO-M", listOf(target("PART", get(scope, "/parts/${rootOf(source)}")["item"]), source))
        val mbom = write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to source.id, "sourceRevisionId" to source.revisionId), status = 201)["id"].asText()

        listOf("EBOM", "MBOM", "ALL").forEach {
            assertThat(get(scope, "/boms?usage=$it&page=0")["items"]).describedAs(it).isEqualTo(get(scope, "/boms?usage=$it")["items"])
        }
        assertThat(ids(get(scope, "/boms?page=0"))).containsExactly(source.id, other.id)
        val manufacturing = get(scope, "/boms?usage=MBOM&page=0")["items"].single()
        assertThat(manufacturing["id"].asText()).isEqualTo(mbom)
        assertThat(manufacturing["source"]["ebomBomId"].asText()).isEqualTo(source.id)
        assertThat(ids(get(scope, "/boms?usage=ALL&page=0&partId=${rootOf(source)}"))).containsExactlyInAnyOrder(source.id, mbom)
        call("GET", "${scope.path}/boms?page=0&partId=missing", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/boms?page=0&usage=NONE", scope.viewer).expect(400, "INVALID_INPUT")
    }

    @Test
    fun `유형이 섞인 발행 ECO는 쪽에도 보이고 근거가 깨진 ECO는 건수에서도 빠진다`() {
        val assembly = bom("V-1")
        val mixed = release("ECO-1", listOf(target("PART", get(scope, "/parts/${rootOf(assembly)}")["item"]), assembly, document("V-DOC")))
        val noNotice = release("ECO-2", listOf(document("N-DOC")))
        val foreign = release("ECO-3", listOf(document("F-DOC")))
        val draft = eco("ECO-4")
        assertThat(ids(get(scope, "/ecos?page=0"))).containsExactly(mixed, noNotice, foreign, draft)

        val own = scope
        scope = newScope()
        val otherScope = scope.id
        val outside = document("OUT-DOC")
        release("ECO-OUT", listOf(outside))
        scope = own
        jdbc.update("update pdm_ecn set scope_id = ?, number = 'ECN-MOVED' where eco_id = ?", otherScope, noNotice)
        jdbc.update("update pdm_eco_item set from_revision_id = ? where eco_id = ?", outside.revisionId, foreign)

        val first = get(scope, "/ecos?page=0&size=2")
        assertThat(ids(first)).containsExactly(mixed, draft)
        assertThat(first["totalItems"].asLong()).isEqualTo(2)
        assertThat(first["totalPages"].asInt()).isEqualTo(1)
        assertThat(first["items"]).isEqualTo(get(scope, "/ecos")["items"])
    }

    @Test
    fun `기호가 든 번호도 전체 목록과 쪽의 순서가 같다`() {
        listOf("P_1", "P1", "P-1-A", "P.1", "P-1", "P.1_B", "P-10").forEach {
            bom(it)
            eco(it)
        }
        listOf("boms", "ecos").forEach { kind ->
            val full = ids(get(scope, "/$kind"))
            assertThat(full).describedAs(kind).hasSize(7).doesNotHaveDuplicates()
            assertThat((0..3).flatMap { ids(get(scope, "/$kind?page=$it&size=2")) }).describedAs(kind).isEqualTo(full)
        }
    }

    @Test
    fun `근거가 깨진 이유마다 발행 ECO가 목록과 건수에서 함께 빠지고 쪽은 비지 않는다`() {
        val names = listOf("A-STATE", "B-ITEMS", "C-NOTICE", "D-OK", "E-OK")
        val targets = names.associateWith { document("$it-DOC") }
        val released = names.associateWith { release(it, listOf(targets.getValue(it))) }
        jdbc.update("update core_revision set lifecycle_state = 'IN_WORK' where id = ?", targets.getValue("A-STATE").revisionId)
        jdbc.update("delete from pdm_eco_item where eco_id = ?", released["B-ITEMS"])
        jdbc.update("update pdm_ecn set id = upper(id) where eco_id = ?", released["C-NOTICE"])

        val pages = (0..1).map { get(scope, "/ecos?page=$it&size=1") }
        assertThat(pages.map { ids(it) }).containsExactly(listOf(released.getValue("D-OK")), listOf(released.getValue("E-OK")))
        pages.forEach {
            assertThat(it["totalItems"].asLong()).isEqualTo(2)
            assertThat(it["totalPages"].asInt()).isEqualTo(2)
        }
        assertThat(pages.flatMap { it["items"].toList() }).isEqualTo(get(scope, "/ecos")["items"].toList())
    }

    @Test
    fun `한 번에 확인하는 묶음을 넘겨도 건수와 순서와 쪽 경계가 전체 목록과 같다`() {
        val hidden = release("D-HIDDEN", listOf(document("H-DOC")))
        val shown = release("E-150R", listOf(document("S-DOC")))
        jdbc.update("delete from pdm_ecn where eco_id = ?", hidden)
        val first = eco("E-000")
        (1..204).forEach { copyEco(first, "E-%03d".format(it)) }

        val pages = (0..1).map { get(scope, "/ecos?page=$it&size=200") }
        assertThat(pages.map { it["items"].size() }).containsExactly(200, 6)
        pages.forEach { assertThat(it["totalItems"].asLong()).isEqualTo(206) }
        val all = pages.flatMap { ids(it) }
        assertThat(all).isEqualTo(ids(get(scope, "/ecos"))).contains(shown).doesNotContain(hidden).doesNotHaveDuplicates()
        assertThat(pages.first()["items"][151]["id"].asText()).isEqualTo(shown)
    }

    @Test
    fun `after로 이으면 전체 목록과 같고 건수와 감춘 ECO를 알리지 않는다`() {
        val hidden = listOf("B-1", "B-2", "B-3", "Z-9").map { release(it, listOf(document("$it-DOC"))) }
        hidden.forEach { jdbc.update("delete from pdm_ecn where eco_id = ?", it) }
        val shown = listOf("A-1", "B_2", "B.2", "C-1").map { eco(it) } + release("C-2", listOf(document("C-DOC")))

        val followed = mutableListOf<String>()
        var after = ""
        do {
            val slice = get(scope, "/ecos?after=$after&size=2")
            assertThat(slice.fieldNames().asSequence().toList()).containsExactlyInAnyOrder("scopeVersion", "items", "hasNext")
            assertThat(slice["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(slice["items"].size()).isEqualTo(if (slice["hasNext"].asBoolean()) 2 else 1)
            followed += ids(slice)
            after = slice["items"].last()["number"].asText()
        } while (slice["hasNext"].asBoolean() && followed.size < 20)

        assertThat(followed).containsExactlyInAnyOrderElementsOf(shown).isEqualTo(ids(get(scope, "/ecos")))
        val end = get(scope, "/ecos?after=$after&size=2")
        assertThat(end["items"]).isEmpty()
        assertThat(end["hasNext"].asBoolean()).isFalse()
        // 딱 맞게 찬 마지막 묶음은 뒤에 감춘 ECO만 남아도 다음이 없다.
        assertThat(get(scope, "/ecos?after=&size=5")["hasNext"].asBoolean()).isFalse()
    }

    @Test
    fun `after 조회는 채운 뒤의 ECO를 읽지 않고 감춘 구간은 묶음으로 건너뛴다`() {
        val first = eco("E-000")
        (1..3).forEach { copyEco(first, "E-%03d".format(it)) }
        fun statements() = sql.capture { assertThat(ids(get(scope, "/ecos?after=&size=2")).first()).isEqualTo(first) }.statements.size
        statements()
        val before = statements()
        (1..60).forEach { copyEco(first, "F-%03d".format(it), "RELEASED") }
        assertThat(statements()).isEqualTo(before)

        copyEco(first, "G-001")
        val beyond = get(scope, "/ecos?after=E-002&size=2")
        assertThat(beyond["items"].map { it["number"].asText() }).containsExactly("E-003", "G-001")
        assertThat(beyond["hasNext"].asBoolean()).isFalse()
    }

    @Test
    fun `after 조회도 같은 권한과 입력 규칙을 따르고 page가 있으면 기존 응답이다`() {
        eco("E-1")
        listOf("after=&size=0", "after=&size=201", "after=${"X".repeat(65)}").forEach {
            call("GET", "${scope.path}/ecos?$it", scope.viewer).expect(400, "INVALID_INPUT")
        }
        call("GET", "${scope.path}/ecos?after=", null).expect(401)
        call("GET", "${scope.path}/ecos?after=", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "/pdm/scopes/missing/ecos?after=", scope.viewer).expect(404, "NOT_FOUND")
        assertThat(get(scope, "/ecos?page=0&after=E-1")).isEqualTo(get(scope, "/ecos?page=0"))
    }

    /** ECO 행만 복사한다. 대상과 ECN이 없으므로 RELEASED로 만들면 감추는 ECO다. */
    private fun copyEco(source: String, number: String, status: String = "DRAFT") = jdbc.update(
        """
        insert into pdm_eco (id, scope_id, number, title, reason, owner_id, status, last_approval_id, version, created_at, updated_at)
        select ?, scope_id, ?, title, reason, owner_id, ?, last_approval_id, version, created_at, updated_at from pdm_eco where id = ?
        """,
        UUID.randomUUID().toString(), number, status, source,
    )

    private fun rootOf(bom: Target) = get(scope, "/boms/${bom.id}")["item"]["rootPartId"].asText()

    private fun bom(number: String, name: String = "이름 $number"): Target {
        val part = write(scope, "POST", "/parts", mapOf("number" to number, "name" to name, "unit" to "EA"), status = 201)
        val body = mapOf("rootPartId" to part["id"].asText(), "rootPartRevisionId" to part["latestRevisionId"].asText(), "usage" to "EBOM")
        return target("BOM", write(scope, "POST", "/boms", body, status = 201))
    }

    private fun document(number: String) =
        target("DOCUMENT", write(scope, "POST", "/documents", mapOf("number" to number, "title" to "이름 $number"), status = 201))

    private fun target(type: String, node: JsonNode) = Target(type, node["id"].asText(), node["latestRevisionId"].asText())

    private fun eco(number: String) = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "변경"), status = 201)["id"].asText()

    private fun release(number: String, targets: List<Target>): String {
        val id = eco(number)
        val items = targets.map { mapOf("entityType" to it.type, "entityId" to it.id, "toRevisionId" to it.revisionId) }
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items))
        val approval = write(scope, "POST", "/ecos/$id/submit", mapOf("approverIds" to listOf(uid(scope.approver))))["lastApprovalId"].asText()
        val decided = call("POST", "/approvals/$approval/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
        return id
    }

    private fun search(q: String, size: Int = 50): JsonNode {
        val response = mvc.perform(
            MockMvcRequestBuilders.get("/api/v1${scope.path}/boms?q={q}&page=0&size=$size", q).header("X-Demo-User", scope.viewer),
        ).andReturn().response
        assertThat(response.status).describedAs(q).isEqualTo(200)
        return mapper.readTree(response.contentAsByteArray)
    }

    private fun ids(list: JsonNode) = list["items"].map { it["id"].asText() }
}
