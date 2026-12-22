package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** CONTRACT 2절 확인 순서: ECO PUT 본문 대상의 소속(404)은 행위 권한(403)과 버전(409)보다 먼저 판정한다. */
@PdmIntegrationTest
class EcoPutOwnershipOrderTest(@Autowired private val jdbc: JdbcTemplate) : PdmFixture() {
    private lateinit var scope: Scope
    private lateinit var other: Scope
    private lateinit var own: Map<String, Any?>
    private lateinit var ecoId: String

    @BeforeEach
    fun setUp() {
        scope = newScope()
        other = newScope()
        own = item("DOCUMENT", createDocument(scope))
        ecoId = write(scope, "POST", "/ecos", mapOf("number" to "ECO-ORDER", "title" to "원본", "reason" to "사유"), scope.editor, 201)["id"].asText()
        write(scope, "PUT", "/ecos/$ecoId", mapOf("title" to "원본", "reason" to "사유", "items" to listOf(own)))
    }

    @Test
    fun `다른 범위나 없는 본문 대상은 버전이 오래돼도 404이고 아무것도 잠그거나 바꾸지 않는다`() {
        val part = createPart(other)
        val bom = write(
            other, "POST", "/boms",
            mapOf("rootPartId" to part["id"].asText(), "rootPartRevisionId" to part["revision"]["revisionId"].asText()),
            other.editor, 201,
        )
        val targets = listOf(
            item("PART", part),
            item("BOM", bom),
            item("DOCUMENT", createDocument(other)),
            own + ("entityId" to UUID.randomUUID().toString()),
        )
        val before = snapshot()
        targets.forEach { target ->
            listOf(scope.version - 1, scope.version, scope.version + 1).forEach { version ->
                lateinit var reply: PdmReply
                val captured = sql.capture { reply = put(scope.editor, version, listOf(own, target)) }
                assertThat(reply.status to reply.json["code"].asText())
                    .describedAs("${target["entityType"]} If-Match=$version 현재=${scope.version}")
                    .isEqualTo(404 to "NOT_FOUND")
                assertThat(captured.statements.filter { it.isForUpdate }).hasSize(1).allMatch { it.touches("pdm_scope") }
                assertThat(captured.insertCount + captured.updateCount + captured.deleteCount).isZero()
            }
        }
        assertThat(snapshot()).isEqualTo(before)
    }

    @Test
    fun `멤버 소속 권한 버전 순으로 판정하고 적법한 저장은 기존 잠금 순서를 지킨다`() {
        val foreign = item("DOCUMENT", createDocument(other))
        val stale = scope.version - 1
        val before = snapshot()

        put(scope.outsider, stale, listOf(foreign)).expect(403, "FORBIDDEN")
        listOf(scope.editor2, scope.manager, scope.viewer).forEach { login ->
            put(login, stale, listOf(foreign)).expect(404, "NOT_FOUND")
            put(login, stale, listOf(own)).expect(403, "FORBIDDEN")
            put(login, scope.version, listOf(own)).expect(403, "FORBIDDEN")
        }
        put(scope.editor, stale, listOf(own)).expect(409, "STALE_VERSION")
        assertThat(snapshot()).isEqualTo(before)

        lateinit var saved: PdmReply
        val captured = sql.capture { saved = put(scope.editor, scope.version, listOf(own)) }
        saved.expect(200)
        assertThat(saved.json["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
        val tables = listOf("pdm_scope", "pdm_eco", "pdm_document", "core_revision")
        assertThat(captured.statements.filter { it.isForUpdate }.map { lock -> tables.single { lock.touches(it) } }).isEqualTo(tables)
        val writeTx = captured.transactions().single { tx -> tx.any { it.isForUpdate } }
        assertThat(writeTx.first().let { it.isForUpdate && it.touches("pdm_scope") }).isTrue()
        assertThat(snapshot().audits).isEqualTo(before.audits + 1)
    }

    @Test
    fun `입력 형식 오류와 중복 규칙은 소속 검사 때문에 순서가 바뀌지 않는다`() {
        val foreign = item("DOCUMENT", createDocument(other))
        val before = snapshot()
        put(scope.editor, scope.version, listOf(foreign, own + ("toRevisionId" to " "))).expect(400, "INVALID_INPUT")
        put(scope.editor, scope.version, listOf(foreign, own + ("entityType" to "ECO"))).expect(400, "INVALID_INPUT")
        put(scope.editor, scope.version, listOf(foreign), title = " ").expect(400, "INVALID_INPUT")
        put(scope.editor, scope.version - 1, listOf(own, own)).expect(409, "STALE_VERSION")
        put(scope.editor, scope.version, listOf(own, own)).expect(400, "INVALID_INPUT")
        assertThat(snapshot()).isEqualTo(before)
    }

    private data class Snapshot(
        val version: Long,
        val eco: Map<String, Any?>,
        val items: List<Map<String, Any?>>,
        val revisions: List<Map<String, Any?>>,
        val audits: Int,
    )

    private fun snapshot() = Snapshot(
        version = jdbc.queryForObject("select version from pdm_scope where id = ?", Long::class.javaObjectType, scope.id)!!,
        eco = jdbc.queryForMap("select * from pdm_eco where id = ?", ecoId),
        items = jdbc.queryForList("select * from pdm_eco_item where eco_id = ? order by sort_no", ecoId),
        revisions = jdbc.queryForList("select * from core_revision where id = ?", own["toRevisionId"]),
        audits = get(scope, "/audit")["items"].size(),
    )

    private fun put(login: String, version: Long, items: List<Map<String, Any?>>, title: String = "변경") =
        call("PUT", "${scope.path}/ecos/$ecoId", login, version, mapOf("title" to title, "reason" to "변경", "items" to items))

    private fun item(type: String, node: JsonNode): Map<String, Any?> = mapOf(
        "entityType" to type,
        "entityId" to node["id"].asText(),
        "toRevisionId" to node["revision"]["revisionId"].asText(),
    )

    private fun createDocument(target: Scope): JsonNode =
        write(target, "POST", "/documents", mapOf("number" to number("DOC"), "title" to "문서"), target.editor, 201)

    private fun createPart(target: Scope): JsonNode =
        write(target, "POST", "/parts", mapOf("number" to number("PART"), "name" to "품목", "unit" to "EA"), target.editor, 201)

    private fun number(prefix: String) = "$prefix-${UUID.randomUUID().toString().take(8)}"
}
