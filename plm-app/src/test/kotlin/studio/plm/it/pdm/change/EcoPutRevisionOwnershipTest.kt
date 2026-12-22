package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.SoftAssertions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** B-3: ECO PUT의 고정 개정은 없거나 다른 부모·다른 범위 소속이면 권한·버전보다 먼저, 잠그지 않고 같은 404로 거부한다. */
@PdmIntegrationTest
class EcoPutRevisionOwnershipTest(@Autowired private val jdbc: JdbcTemplate) : PdmFixture() {
    /** A.1은 발행됐고 B.1은 작성 중인 문서. */
    private data class Revised(val id: String, val released: String, val working: String)

    private lateinit var scope: Scope
    private lateinit var other: Scope
    private lateinit var own: Revised
    private lateinit var sibling: Revised
    private lateinit var foreign: Revised
    private lateinit var ecoId: String

    @BeforeEach
    fun setUp() {
        scope = newScope()
        other = newScope()
        own = revisedDocument(scope)
        sibling = revisedDocument(scope)
        foreign = revisedDocument(other)
        ecoId = createEco(scope, listOf(item("DOCUMENT", own.id, own.released, own.working)))
    }

    @Test
    fun `B-3 문서의 잘못된 변경 전후 개정은 버전과 소유 여부에 관계없이 구분되지 않는 404다`() {
        val missing = UUID.randomUUID().toString()
        val cases = mapOf(
            "from 없음" to item("DOCUMENT", own.id, missing, own.working),
            "from 같은 범위 다른 부모" to item("DOCUMENT", own.id, sibling.released, own.working),
            "from 다른 범위" to item("DOCUMENT", own.id, foreign.released, own.working),
            "to 없음" to item("DOCUMENT", own.id, own.released, missing),
            "to 같은 범위 다른 부모" to item("DOCUMENT", own.id, own.released, sibling.working),
            "to 다른 범위" to item("DOCUMENT", own.id, own.released, foreign.working),
        )
        val callers = listOf(
            scope.editor to scope.version,
            scope.editor to scope.version - 1,
            scope.editor2 to scope.version,
            scope.editor2 to scope.version - 1,
        )
        assertRejected(cases, callers)
        cases.values.forEach { put(scope.outsider, scope.version - 1, listOf(it)).expect(403, "FORBIDDEN") }
    }

    @Test
    fun `B-3 품목과 BOM도 다른 부모와 다른 범위의 개정을 같은 404로 거부한다`() {
        val cases = listOf("PART", "BOM").flatMap { type ->
            val (mine, near, far) = listOf(scope, scope, other).map { target ->
                val part = createPart(target)
                if (type == "PART") part else createBom(target, part)
            }
            listOf("다른 부모" to near, "다른 범위" to far).flatMap { (label, wrong) ->
                listOf(
                    "$type from $label" to item(type, mine.id(), wrong.revision(), mine.revision()),
                    "$type to $label" to item(type, mine.id(), null, wrong.revision()),
                )
            }
        }.toMap()
        assertRejected(cases, listOf(scope.editor to scope.version, scope.editor to scope.version - 1, scope.editor2 to scope.version))
    }

    @Test
    fun `B-3 정상 개정은 권한 버전 순과 기존 잠금 순서를 지키고 형식과 중복 오류는 400이다`() {
        val valid = item("DOCUMENT", own.id, own.released, own.working)
        val before = snapshot()
        put(scope.editor2, scope.version - 1, listOf(valid)).expect(403, "FORBIDDEN")
        put(scope.editor, scope.version - 1, listOf(valid)).expect(409, "STALE_VERSION")
        listOf(
            listOf(valid + ("fromRevisionId" to " ")) to "INVALID_FORMAT",
            listOf(valid + ("toRevisionId" to " ")) to "INVALID_FORMAT",
            listOf(valid, valid) to "DUPLICATE_VALUE",
        ).forEach { (items, violation) ->
            val error = put(scope.editor, scope.version, items).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].map { it["code"].asText() }).containsExactly(violation)
        }
        assertThat(snapshot()).isEqualTo(before)

        lateinit var saved: PdmReply
        val captured = sql.capture { saved = put(scope.editor, scope.version, listOf(valid)) }
        val row = saved.expect(200)["result"]["items"].single()
        assertThat(row["from"]["revisionId"].asText()).isEqualTo(own.released)
        assertThat(row["to"]["revisionId"].asText()).isEqualTo(own.working)
        assertThat(saved.json["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
        val tables = listOf("pdm_scope", "pdm_eco", "pdm_document", "core_revision")
        assertThat(captured.statements.filter { it.isForUpdate }.map { lock -> tables.single { lock.touches(it) } }).isEqualTo(tables)
        val writeTx = captured.transactions().single { tx -> tx.any { it.isForUpdate } }
        assertThat(writeTx.first().let { it.isForUpdate && it.touches("pdm_scope") }).isTrue()
        assertThat(snapshot().audits).isEqualTo(listOf(before.audits[0] + 1, before.audits[1]))
    }

    private fun assertRejected(cases: Map<String, Map<String, Any?>>, callers: List<Pair<String, Long>>) {
        val before = snapshot()
        val bodies = mutableSetOf<String>()
        val soft = SoftAssertions()
        cases.forEach { (name, target) ->
            callers.forEach { (login, version) ->
                val label = "$name / ${if (login == scope.editor) "소유자" else "비소유자"} / ${if (version == scope.version) "현재" else "낡은"} 버전"
                lateinit var reply: PdmReply
                val captured = sql.capture { reply = put(login, version, listOf(target)) }
                soft.assertThat("${reply.status} ${reply.json["code"].asText()}").describedAs(label).isEqualTo("404 NOT_FOUND")
                soft.assertThat(captured.statements.filter { it.isForUpdate && !it.touches("pdm_scope") }.map { it.sql })
                    .describedAs("$label: 루트 외 잠금").isEmpty()
                soft.assertThat(captured.statements.count { it.isForUpdate }).describedAs("$label: 루트 잠금").isEqualTo(1)
                soft.assertThat(captured.insertCount + captured.updateCount + captured.deleteCount).describedAs("$label: DML").isZero()
                bodies += "${reply.json["message"]} ${reply.json["violations"]}"
            }
        }
        soft.assertThat(bodies).describedAs("응답 본문으로 존재를 구분할 수 없어야 한다").hasSize(1)
        soft.assertThat(snapshot()).isEqualTo(before)
        soft.assertAll()
    }

    private data class Snapshot(
        val scopes: List<Map<String, Any?>>,
        val eco: Map<String, Any?>,
        val items: List<Map<String, Any?>>,
        val revisions: List<Map<String, Any?>>,
        val audits: List<Int>,
    )

    private fun snapshot() = Snapshot(
        scopes = jdbc.queryForList("select * from pdm_scope where id in (?, ?) order by id", scope.id, other.id),
        eco = jdbc.queryForMap("select * from pdm_eco where id = ?", ecoId),
        items = jdbc.queryForList("select * from pdm_eco_item where eco_id = ? order by sort_no", ecoId),
        revisions = listOf(own, sibling, foreign).flatMap { listOf(it.released, it.working) }
            .map { jdbc.queryForMap("select * from core_revision where id = ?", it) },
        audits = listOf(scope, other).map { get(it, "/audit")["items"].size() },
    )

    private fun put(login: String, version: Long, items: List<Map<String, Any?>>) =
        call("PUT", "${scope.path}/ecos/$ecoId", login, version, mapOf("title" to "변경", "reason" to "변경", "items" to items))

    private fun item(type: String, id: String, from: String?, to: String): Map<String, Any?> =
        mapOf("entityType" to type, "entityId" to id, "fromRevisionId" to from, "toRevisionId" to to)

    private fun createEco(target: Scope, items: List<Map<String, Any?>>): String {
        val id = write(target, "POST", "/ecos", mapOf("number" to number("ECO"), "title" to "원본", "reason" to "사유"), target.editor, 201).id()
        write(target, "PUT", "/ecos/$id", mapOf("title" to "원본", "reason" to "사유", "items" to items))
        return id
    }

    private fun revisedDocument(target: Scope): Revised {
        val doc = write(target, "POST", "/documents", mapOf("number" to number("DOC"), "title" to "문서"), target.editor, 201)
        val eco = createEco(target, listOf(item("DOCUMENT", doc.id(), null, doc.revision())))
        val approval = write(target, "POST", "/ecos/$eco/submit", mapOf("approverIds" to listOf(uid(target.approver))))["lastApprovalId"].asText()
        target.version = call("POST", "/approvals/$approval/approve", target.approver, target.version, emptyMap<String, Any>())
            .expect(200)["projectVersion"].asLong()
        val next = write(target, "POST", "/documents/${doc.id()}/revisions", mapOf("change" to "NEW_REVISION"), target.editor, 201)
        return Revised(doc.id(), doc.revision(), next.revision())
    }

    private fun createPart(target: Scope): JsonNode =
        write(target, "POST", "/parts", mapOf("number" to number("PART"), "name" to "품목", "unit" to "EA"), target.editor, 201)

    private fun createBom(target: Scope, part: JsonNode): JsonNode =
        write(target, "POST", "/boms", mapOf("rootPartId" to part.id(), "rootPartRevisionId" to part.revision()), target.editor, 201)

    private fun JsonNode.id() = this["id"].asText()

    private fun JsonNode.revision() = this["revision"]["revisionId"].asText()

    private fun number(prefix: String) = "$prefix-${UUID.randomUUID().toString().take(8)}"
}
