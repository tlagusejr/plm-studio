package studio.plm.it.pdm

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.util.UUID

/** 소유자 변경: MANAGER와 편집 역할인 현재 소유자만 바꾸고, 누가 누구에게 넘겼는지 감사에 남는다. */
@PdmIntegrationTest
class PdmOwnerHttpTest : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `MANAGER는 남의 초안을 다른 편집자에게 넘기고 새 소유자만 고칠 수 있다`() {
        val part = create("/parts", mapOf("number" to "OWN-1", "name" to "품목", "unit" to "EA"))
        val put = mapOf("name" to "새 이름", "unit" to "EA")
        call("PUT", "${scope.path}/parts/$part", scope.editor2, scope.version, put).expect(403, "FORBIDDEN")
        // 초안이 남은 소유자는 뺄 수 없다.
        call("DELETE", "${scope.path}/members/${uid(scope.editor)}", scope.manager, scope.version).expect(409, "REFERENCE_IN_USE")

        val result = change("PART", part, scope.editor2, scope.manager)
        assertThat(result["ownerId"].asText()).isEqualTo(uid(scope.editor2))

        assertThat(get(scope, "/parts/$part")["item"]["ownerId"].asText()).isEqualTo(uid(scope.editor2))
        call("PUT", "${scope.path}/parts/$part", scope.editor, scope.version, put).expect(403, "FORBIDDEN")
        write(scope, "PUT", "/parts/$part", put, scope.editor2)
        val record = get(scope, "/audit")["items"].single { it["action"].asText() == "PDM_OWNER_CHANGED" }
        assertThat(record["actorId"].asText()).isEqualTo(uid(scope.manager))
        assertThat(record["subjectRef"]["entityType"].asText()).isEqualTo("PART")
        assertThat(record["subjectRef"]["entityId"].asText()).isEqualTo(part)
        assertThat(record["beforeState"].asText()).isEqualTo("owner=사용자(${uid(scope.editor)})")
        assertThat(record["afterState"].asText()).isEqualTo("owner=사용자(${uid(scope.editor2)})")
        write(scope, "DELETE", "/members/${uid(scope.editor)}", null, scope.manager)
    }

    @Test
    fun `현재 소유자는 모든 유형을 직접 넘기고 넘긴 뒤에는 다시 바꿀 수 없다`() {
        val part = create("/parts", mapOf("number" to "OWN-2", "name" to "품목", "unit" to "EA"))
        val partRevision = get(scope, "/parts/$part")["item"]["latestRevisionId"].asText()
        val targets = mapOf(
            "PART" to part,
            "BOM" to create("/boms", mapOf("rootPartId" to part, "rootPartRevisionId" to partRevision)),
            "DOCUMENT" to create("/documents", mapOf("number" to "OWN-DOC", "title" to "문서")),
            "ECO" to create("/ecos", mapOf("number" to "OWN-ECO", "title" to "변경", "reason" to "사유")),
            "ECR" to create("/ecrs", mapOf("number" to "OWN-ECR", "title" to "요청", "reason" to "사유")),
        )
        targets.forEach { (type, id) ->
            change(type, id, scope.editor2, scope.editor)
            put(type, id, scope.editor, scope.editor).expect(403, "FORBIDDEN")
        }
        listOf("parts" to "PART", "boms" to "BOM", "documents" to "DOCUMENT", "ecos" to "ECO", "ecrs" to "ECR").forEach { (path, type) ->
            assertThat(get(scope, "/$path/${targets[type]}")["item"]["ownerId"].asText()).describedAs(type).isEqualTo(uid(scope.editor2))
        }
    }

    @Test
    fun `권한과 새 소유자의 자격과 버전을 확인하고 거절하면 아무것도 바꾸지 않는다`() {
        val part = create("/parts", mapOf("number" to "OWN-3", "name" to "품목", "unit" to "EA"))
        val before = scope.version
        listOf(scope.editor2, scope.approver, scope.viewer, scope.outsider).forEach { put("PART", part, scope.editor2, it).expect(403, "FORBIDDEN") }
        listOf(scope.approver, scope.viewer, scope.outsider, scope.editor).forEach { put("PART", part, it, scope.manager).expect(400, "INVALID_INPUT") }
        call("PUT", "${scope.path}/owners/PART/$part", scope.manager, before - 1, mapOf("ownerId" to uid(scope.editor2))).expect(409, "STALE_VERSION")
        put("PART", UUID.randomUUID().toString(), scope.editor2, scope.manager).expect(404, "NOT_FOUND")
        put("ECN", part, scope.editor2, scope.manager).expect(404, "NOT_FOUND")
        put("BOM", part, scope.editor2, scope.manager).expect(404, "NOT_FOUND")
        val other = newScope()
        call("PUT", "${other.path}/owners/PART/$part", other.manager, other.version, mapOf("ownerId" to uid(other.editor))).expect(404, "NOT_FOUND")

        assertThat(get(scope, "/parts/$part")["item"]["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(get(scope, "/audit")["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(get(scope, "/audit")["items"].map { it["action"].asText() }).doesNotContain("PDM_OWNER_CHANGED")
    }

    @Test
    fun `결재 중이거나 발행된 ECO의 소유자는 바꿀 수 없다`() {
        val doc = create("/documents", mapOf("number" to "OWN-DOC-2", "title" to "문서"))
        val eco = create("/ecos", mapOf("number" to "OWN-ECO-2", "title" to "변경", "reason" to "사유"))
        val revision = get(scope, "/documents/$doc")["item"]["latestRevisionId"].asText()
        val item = mapOf("entityType" to "DOCUMENT", "entityId" to doc, "toRevisionId" to revision)
        write(scope, "PUT", "/ecos/$eco", mapOf("title" to "변경", "reason" to "사유", "items" to listOf(item)))
        val submitted = write(scope, "POST", "/ecos/$eco/submit", mapOf("approverIds" to listOf(uid(scope.approver))))
        put("ECO", eco, scope.editor2, scope.manager).expect(409, "INVALID_TRANSITION")
        val approval = submitted["lastApprovalId"].asText()
        scope.version = call("POST", "/approvals/$approval/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)["projectVersion"].asLong()
        put("ECO", eco, scope.editor2, scope.manager).expect(409, "INVALID_TRANSITION")

        // 발행된 문서는 넘길 수 있고 새 소유자가 다음 개정을 시작한다.
        change("DOCUMENT", doc, scope.editor2, scope.manager)
        write(scope, "POST", "/documents/$doc/revisions", mapOf("change" to "NEW_REVISION"), scope.editor2, 201)
    }

    @Test
    fun `범위 소유자는 MANAGER에게만 넘기고 이전 소유자의 역할 고정이 풀린다`() {
        put("SCOPE", scope.id, scope.editor, scope.manager).expect(400, "INVALID_INPUT")
        put("SCOPE", scope.id, scope.editor, scope.editor).expect(403, "FORBIDDEN")
        write(scope, "PUT", "/members/${uid(scope.editor)}", mapOf("role" to "MANAGER"), scope.manager)
        change("SCOPE", scope.id, scope.editor, scope.editor)

        assertThat(get(scope)["ownerId"].asText()).isEqualTo(uid(scope.editor))
        call("DELETE", "${scope.path}/members/${uid(scope.editor)}", scope.manager, scope.version).expect(409, "REFERENCE_IN_USE")
        write(scope, "DELETE", "/members/${uid(scope.manager)}", null, scope.editor)
    }

    private fun create(suffix: String, body: Any): String = write(scope, "POST", suffix, body, scope.editor, 201)["id"].asText()

    private fun put(type: String, id: String, to: String, login: String): PdmReply =
        call("PUT", "${scope.path}/owners/$type/$id", login, scope.version, mapOf("ownerId" to uid(to)))

    private fun change(type: String, id: String, to: String, login: String): JsonNode =
        write(scope, "PUT", "/owners/$type/$id", mapOf("ownerId" to uid(to)), login)
}
