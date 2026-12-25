package studio.plm.it.pdm

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import studio.plm.core.testkit.UserDeactivator
import studio.plm.core.user.SystemRole
import java.util.UUID
import javax.sql.DataSource

/** 범위별 소유자 변경 규칙: 누가 바꿀 수 있는지, 바꾼 규칙이 소유자 변경에 어떻게 적용되는지 확인한다. */
@PdmIntegrationTest
class PdmOwnerChangeRuleHttpTest : PdmFixture() {
    @Autowired private lateinit var dataSource: DataSource
    @Autowired private lateinit var deactivator: UserDeactivator

    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `OWN-01 새 범위는 기본 규칙이고 규칙을 모르는 기존 호출이 그대로 동작한다`() {
        val manager = login()
        val created = call("POST", "/pdm/scopes", manager, null, mapOf("code" to "r-${UUID.randomUUID().toString().take(8)}", "name" to "범위"))
            .expect(201)
        assertThat(created.path("ownerChangeRule").asText()).isEqualTo(DEFAULT)

        val listed = call("GET", "/pdm/scopes", manager).expect(200)["items"].single { it["id"].asText() == created["id"].asText() }
        assertThat(listed.path("ownerChangeRule").asText()).isEqualTo(DEFAULT)
        assertThat(get(scope).path("ownerChangeRule").asText()).isEqualTo(DEFAULT)
        assertThat(get(scope, "", login(SystemRole.ADMIN)).path("ownerChangeRule").asText()).isEqualTo(DEFAULT)

        val part = part("RULE-1")
        put("PART", part, scope.editor2, scope.editor).expect(200)
    }

    @Test
    fun `OWN-02 관리자만 규칙이면 편집자 소유자는 모든 유형에서 403이고 MANAGER는 바꾼다`() {
        val part = part("RULE-2")
        val partRevision = get(scope, "/parts/$part")["item"]["latestRevisionId"].asText()
        val targets = mapOf(
            "PART" to part,
            "BOM" to create("/boms", mapOf("rootPartId" to part, "rootPartRevisionId" to partRevision)),
            "DOCUMENT" to create("/documents", mapOf("number" to "RULE-DOC", "title" to "문서")),
            "ECO" to create("/ecos", mapOf("number" to "RULE-ECO", "title" to "변경", "reason" to "사유")),
            "ECR" to create("/ecrs", mapOf("number" to "RULE-ECR", "title" to "요청", "reason" to "사유")),
        )
        rule(MANAGER_ONLY)

        targets.forEach { (type, id) ->
            val denied = put(type, id, scope.editor2, scope.editor).expect(403, "FORBIDDEN")
            assertThat(denied["message"].asText()).describedAs(type).contains("MANAGER만")
            write(scope, "PUT", "/owners/$type/$id", mapOf("ownerId" to uid(scope.editor2)), scope.manager)
        }
        listOf("parts" to "PART", "boms" to "BOM", "documents" to "DOCUMENT", "ecos" to "ECO", "ecrs" to "ECR").forEach { (path, type) ->
            assertThat(get(scope, "/$path/${targets[type]}")["item"]["ownerId"].asText()).describedAs(type).isEqualTo(uid(scope.editor2))
        }

        // 범위 소유자는 항상 MANAGER다. 편집자는 바꿀 수 없고, 소유자가 아닌 MANAGER도 바꿀 수 있다.
        put("SCOPE", scope.id, scope.editor2, scope.editor).expect(403, "FORBIDDEN")
        write(scope, "PUT", "/members/${uid(scope.editor2)}", mapOf("role" to "MANAGER"), scope.manager)
        write(scope, "PUT", "/owners/SCOPE/${scope.id}", mapOf("ownerId" to uid(scope.editor2)), scope.manager)
        write(scope, "PUT", "/owners/SCOPE/${scope.id}", mapOf("ownerId" to uid(scope.manager)), scope.manager)
    }

    @Test
    fun `OWN-03 규칙은 MANAGER만 바꾸고 401·400·404·403·409 순서를 지킨다`() {
        part("RULE-3")
        val admin = login(SystemRole.ADMIN)
        val inactive = login()
        deactivator.deactivate(uid(inactive))
        val before = scope.version
        val path = "${scope.path}/owner-change-rule"
        val body = mapOf("rule" to MANAGER_ONLY)

        listOf(null, "nobody-${UUID.randomUUID()}", inactive).forEach { call("PUT", path, it, before, body).expect(401, "UNAUTHENTICATED") }

        // 입력 형식은 범위 확인보다 먼저다.
        val missing = "/pdm/scopes/${UUID.randomUUID()}/owner-change-rule"
        call("PUT", missing, scope.manager, null, body).expect(400, "INVALID_INPUT")
        call("PUT", path, scope.manager, null, body).expect(400, "INVALID_INPUT")
        call("PUT", path, scope.manager, -1, body).expect(400, "INVALID_INPUT")
        listOf(emptyMap(), mapOf("rule" to null), mapOf("rule" to "OWNER_ONLY"), mapOf("rule" to "manager_only"), mapOf("rule" to 9))
            .forEach { call("PUT", path, scope.manager, before, it).expect(400, "INVALID_INPUT") }

        call("PUT", missing, scope.manager, before, body).expect(404, "NOT_FOUND")
        call("PUT", "/pdm/scopes/${scope.id.uppercase()}/owner-change-rule", scope.manager, before, body).expect(404, "NOT_FOUND")

        // MANAGER가 아니면 낡은 버전이어도 403이다.
        listOf(scope.editor, scope.approver, scope.viewer, scope.outsider, admin).forEach {
            call("PUT", path, it, before, body).expect(403, "FORBIDDEN")
            call("PUT", path, it, 0, body).expect(403, "FORBIDDEN")
        }

        call("PUT", path, scope.manager, before - 1, body).expect(409, "STALE_VERSION")

        assertThat(get(scope).path("ownerChangeRule").asText()).isEqualTo(DEFAULT)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(ruleAudits()).isEmpty()
    }

    @Test
    fun `숫자로 온 enum 값은 400이고 규칙·역할·감사가 그대로다`() {
        val path = "${scope.path}/owner-change-rule"
        val audits = get(scope, "/audit")["items"].size()

        // 숫자를 순서로 읽으면 0은 MANAGER_ONLY다. 문자열로 감싼 숫자도 같다.
        listOf<Any>(0, 1, "0", "1", 0.0).forEach { value ->
            val error = call("PUT", path, scope.manager, scope.version, mapOf("rule" to value)).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].single()["field"].asText()).describedAs("$value").isEqualTo("rule")
        }
        call("PUT", "${scope.path}/members/${uid(scope.viewer)}", scope.manager, scope.version, mapOf("role" to 0)).expect(400, "INVALID_INPUT")

        assertThat(get(scope)["ownerChangeRule"].asText()).isEqualTo(DEFAULT)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/audit")["items"]).hasSize(audits)
        rule(MANAGER_ONLY)
    }

    @Test
    fun `범위 잠금 대기를 넘기면 409 LOCK_CONFLICT이고 잠금이 풀리면 같은 요청이 성공한다`() {
        val path = "${scope.path}/owner-change-rule"
        dataSource.connection.use { holder ->
            holder.autoCommit = false
            try {
                holder.prepareStatement("select id from pdm_scope where id = ? for update").use { it.setString(1, scope.id); it.executeQuery().close() }
                call("PUT", path, scope.manager, scope.version, mapOf("rule" to MANAGER_ONLY)).expect(409, "LOCK_CONFLICT")
            } finally {
                holder.rollback()
            }
        }
        assertThat(get(scope)["ownerChangeRule"].asText()).isEqualTo(DEFAULT)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        rule(MANAGER_ONLY)
    }

    @Test
    fun `OWN-04 바뀐 규칙만 전후 값을 감사에 남기고 같은 값 저장은 버전만 올린다`() {
        val stale = scope.version
        val changed = rule(MANAGER_ONLY)
        assertThat(changed["ownerChangeRule"].asText()).isEqualTo(MANAGER_ONLY)
        assertThat(changed["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(changed["myRole"].asText()).isEqualTo("MANAGER")

        val record = ruleAudits().single()
        assertThat(record["actorId"].asText()).isEqualTo(uid(scope.manager))
        assertThat(record["subjectRef"]["module"].asText()).isEqualTo("PDM")
        assertThat(record["subjectRef"]["entityType"].asText()).isEqualTo("SCOPE")
        assertThat(record["subjectRef"]["entityId"].asText()).isEqualTo(scope.id)
        assertThat(record["beforeState"].asText()).isEqualTo(DEFAULT)
        assertThat(record["afterState"].asText()).isEqualTo(MANAGER_ONLY)

        rule(MANAGER_ONLY)
        assertThat(ruleAudits()).hasSize(1)
        // 같은 요청을 옛 버전으로 다시 보내면 409이고 값은 그대로다.
        call("PUT", "${scope.path}/owner-change-rule", scope.manager, stale, mapOf("rule" to MANAGER_ONLY)).expect(409, "STALE_VERSION")
        assertThat(get(scope)["ownerChangeRule"].asText()).isEqualTo(MANAGER_ONLY)

        rule(DEFAULT)
        assertThat(ruleAudits().map { it["beforeState"].asText() to it["afterState"].asText() })
            .containsExactlyInAnyOrder(DEFAULT to MANAGER_ONLY, MANAGER_ONLY to DEFAULT)
    }

    @Test
    fun `OWN-05 규칙을 바꾼 직후 이전 화면의 요청은 403이 409보다 먼저다`() {
        val part = part("RULE-5")
        write(scope, "PUT", "/members/${uid(scope.editor2)}", mapOf("role" to "MANAGER"), scope.manager)

        // 규칙 변경이 먼저 끝났다. 이전 버전을 든 편집자 소유자는 403, 다른 MANAGER는 409다.
        var stale = scope.version
        rule(MANAGER_ONLY)
        put("PART", part, scope.editor2, scope.editor, stale).expect(403, "FORBIDDEN")
        put("PART", part, scope.editor2, scope.editor2, stale).expect(409, "STALE_VERSION")

        // 완화한 뒤 편집자 소유자의 낡은 요청은 409이고 다시 읽고 보내면 성공한다.
        stale = scope.version
        rule(DEFAULT)
        put("PART", part, scope.editor2, scope.editor, stale).expect(409, "STALE_VERSION")
        scope.version = get(scope)["scopeVersion"].asLong()
        stale = scope.version
        write(scope, "PUT", "/owners/PART/$part", mapOf("ownerId" to uid(scope.editor2)), scope.editor)

        // 소유자 변경이 먼저 끝났다. 이전 버전의 규칙 변경은 409다.
        call("PUT", "${scope.path}/owner-change-rule", scope.manager, stale, mapOf("rule" to MANAGER_ONLY)).expect(409, "STALE_VERSION")
        assertThat(get(scope)["ownerChangeRule"].asText()).isEqualTo(DEFAULT)
    }

    @Test
    fun `OWN-06 규칙 변경과 소유자 변경이 동시에 오면 하나만 성공한다`() {
        repeat(5) { round ->
            if (get(scope)["ownerChangeRule"].asText() != DEFAULT) rule(DEFAULT)
            val part = part("RULE-6-$round")
            val version = scope.version

            val (ruled, owned) = race(
                { call("PUT", "${scope.path}/owner-change-rule", scope.manager, version, mapOf("rule" to MANAGER_ONLY)) },
                { put("PART", part, scope.editor2, scope.editor, version) },
            )

            val outcome = listOf(ruled, owned).map { it.status to it.json.path("code").asText() }
            val ruleWon = listOf(200 to "", 403 to "FORBIDDEN")
            val ownerWon = listOf(409 to "STALE_VERSION", 200 to "")
            assertThat(outcome).describedAs("round $round").isIn(ruleWon, ownerWon)
            scope.version++
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(get(scope, "/parts/$part")["item"]["ownerId"].asText())
                .isEqualTo(uid(if (outcome == ruleWon) scope.editor else scope.editor2))
        }
    }

    private fun create(suffix: String, body: Any): String = write(scope, "POST", suffix, body, scope.editor, 201)["id"].asText()

    private fun part(number: String): String = create("/parts", mapOf("number" to number, "name" to "품목", "unit" to "EA"))

    private fun rule(value: String): JsonNode = write(scope, "PUT", "/owner-change-rule", mapOf("rule" to value), scope.manager)

    private fun put(type: String, id: String, to: String, login: String, version: Long = scope.version): PdmReply =
        call("PUT", "${scope.path}/owners/$type/$id", login, version, mapOf("ownerId" to uid(to)))

    private fun ruleAudits() = get(scope, "/audit")["items"].filter { it["action"].asText() == "PDM_OWNER_CHANGE_RULE_CHANGED" }

    private companion object {
        const val DEFAULT = "MANAGER_AND_OWNER"
        const val MANAGER_ONLY = "MANAGER_ONLY"
    }
}
