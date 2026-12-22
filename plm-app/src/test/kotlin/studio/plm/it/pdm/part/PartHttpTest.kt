package studio.plm.it.pdm.part

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.PdmRefs
import java.util.UUID

@PdmIntegrationTest
class PartHttpTest(
    @Autowired private val revisions: RevisionService,
    @Autowired private val txManager: PlatformTransactionManager,
) : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `PART-01 품번 정규화와 범위 내 중복 409`() {
        val created = write(
            scope,
            "POST",
            "/parts",
            mapOf("number" to " p-100 ", "name" to "모터", "description" to "설명", "unit" to "EA"),
            scope.editor,
            201,
        )
        assertThat(created["number"].asText()).isEqualTo("P-100")
        assertThat(created["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(created["revision"]["revisionLabel"].asText()).isEqualTo("A")
        assertThat(created["revision"]["iteration"].asInt()).isEqualTo(1)
        assertThat(created["revision"]["state"].asText()).isEqualTo("IN_WORK")

        val duplicate = call(
            "POST",
            scope.path + "/parts",
            scope.editor,
            scope.version,
            mapOf("number" to "P-100", "name" to "중복", "unit" to "EA"),
        )
        duplicate.expect(409, "DUPLICATE")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        call(
            "POST",
            scope.path + "/parts",
            scope.editor,
            scope.version,
            mapOf("number" to "한글", "name" to "이름", "unit" to "EA"),
        ).expect(400, "INVALID_INPUT")
        call(
            "POST",
            scope.path + "/parts",
            scope.editor,
            scope.version,
            mapOf("number" to "P-101", "name" to " ", "unit" to "EA"),
        ).expect(400, "INVALID_INPUT")

        assertThat(get(scope, "/parts?q=p-10")["items"].map { it["number"].asText() }).containsExactly("P-100")
        assertThat(get(scope, "/parts?q=모터")["items"].map { it["number"].asText() }).containsExactly("P-100")
        val other = newScope()
        val otherPart = write(
            other,
            "POST",
            "/parts",
            mapOf("number" to "P-100", "name" to "다른 범위", "unit" to "EA"),
            other.editor,
            201,
        )
        assertThat(otherPart["number"].asText()).isEqualTo("P-100")
    }

    @Test
    fun `PART-02 초안은 소유자만 수정하며 MANAGER·ADMIN도 403`() {
        val part = createPart("P-200")
        val partId = part["id"].asText()
        fun put(login: String) = call(
            "PUT",
            "${scope.path}/parts/$partId",
            login,
            scope.version,
            mapOf("name" to "바뀐 이름", "description" to "바뀐 설명", "unit" to "KG"),
        )
        listOf(scope.manager, scope.editor2, scope.viewer, scope.outsider).forEach { login ->
            put(login).expect(403, "FORBIDDEN")
        }
        val adminLogin = login(SystemRole.ADMIN)
        write(scope, "PUT", "/members/${uid(adminLogin)}", mapOf("role" to "EDITOR"), scope.manager)
        put(adminLogin).expect(403, "FORBIDDEN")
        assertThat(get(scope, "/parts/$partId")["item"]["name"].asText()).isEqualTo("품목 P-200")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)

        val saved = write(
            scope,
            "PUT",
            "/parts/$partId",
            mapOf(
                "name" to "바뀐 이름",
                "description" to "바뀐 설명",
                "unit" to "KG",
                "ownerId" to uid(scope.manager),
                "state" to "RELEASED",
                "scopeVersion" to 999,
            ),
        )
        assertThat(saved["name"].asText()).isEqualTo("바뀐 이름")
        assertThat(saved["description"].asText()).isEqualTo("바뀐 설명")
        assertThat(saved["unit"].asText()).isEqualTo("KG")
        assertThat(saved["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(saved["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(saved["revision"]["iteration"].asInt()).isEqualTo(1)
    }

    @Test
    fun `PART-03 최신 IN_WORK에서만 새 반복, 최신 RELEASED에서만 새 개정`() {
        val part = createPart("P-300")
        val partId = part["id"].asText()
        val firstRevision = part["revision"]["revisionId"].asText()
        val iteration = write(
            scope,
            "POST",
            "/parts/$partId/revisions",
            mapOf("change" to "NEW_ITERATION", "note" to "반복"),
            scope.editor,
            201,
        )
        assertThat(iteration["revision"]["revisionLabel"].asText()).isEqualTo("A")
        assertThat(iteration["revision"]["iteration"].asInt()).isEqualTo(2)
        assertThat(iteration["name"].asText()).isEqualTo("품목 P-300")
        val secondRevision = iteration["revision"]["revisionId"].asText()

        call(
            "POST",
            "${scope.path}/parts/$partId/revisions",
            scope.editor,
            scope.version,
            mapOf("change" to "NEW_REVISION"),
        ).expect(409, "INVALID_TRANSITION")
        assertThat(get(scope, "/parts/$partId/revisions")["items"]).hasSize(2)

        releaseRevision(secondRevision)
        call(
            "PUT",
            "${scope.path}/parts/$partId",
            scope.editor,
            scope.version,
            mapOf("name" to "막힘", "unit" to "EA"),
        ).expect(409, "INVALID_TRANSITION")
        call(
            "POST",
            "${scope.path}/parts/$partId/revisions",
            scope.editor,
            scope.version,
            mapOf("change" to "NEW_ITERATION"),
        ).expect(409, "INVALID_TRANSITION")
        val revision = write(
            scope,
            "POST",
            "/parts/$partId/revisions",
            mapOf("change" to "NEW_REVISION", "note" to "정식"),
            scope.editor,
            201,
        )
        assertThat(revision["revision"]["revisionLabel"].asText()).isEqualTo("B")
        assertThat(revision["revision"]["iteration"].asInt()).isEqualTo(1)
        assertThat(revision["name"].asText()).isEqualTo("품목 P-300")
        assertThat(get(scope, "/parts/$partId/revisions")["items"].size()).isEqualTo(3)
        val old = get(scope, "/parts/$partId?revisionId=$firstRevision")["item"]
        assertThat(old["revision"]["revisionId"].asText()).isEqualTo(firstRevision)
        assertThat(old["latestRevisionId"].asText()).isEqualTo(revision["revision"]["revisionId"].asText())
    }

    @Test
    fun `PART-04 없는 고정 개정은 404이며 최신본으로 대체하지 않는다`() {
        val first = createPart("P-400")
        val second = createPart("P-401")
        val missing = UUID.randomUUID().toString()
        call("GET", "${scope.path}/parts/${first["id"].asText()}?revisionId=$missing", scope.viewer)
            .expect(404, "NOT_FOUND")
        call(
            "GET",
            "${scope.path}/parts/${first["id"].asText()}?revisionId=${second["revision"]["revisionId"].asText()}",
            scope.viewer,
        ).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/parts/$missing", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/parts/${first["id"].asText()}/revisions", scope.viewer)
            .expect(200)
            .also { assertThat(it["items"]).hasSize(1) }
    }

    @Test
    fun `PART-05 다른 범위 부모·자식 ID는 404, 비멤버는 403`() {
        val part = createPart("P-500")
        val other = newScope()
        val foreign = write(
            other,
            "POST",
            "/parts",
            mapOf("number" to "P-500", "name" to "외부", "unit" to "EA"),
            other.editor,
            201,
        )
        call("GET", "${scope.path}/parts/${foreign["id"].asText()}", scope.viewer).expect(404, "NOT_FOUND")
        call(
            "PUT",
            "${scope.path}/parts/${foreign["id"].asText()}",
            scope.editor,
            scope.version,
            mapOf("name" to "x", "unit" to "EA"),
        ).expect(404, "NOT_FOUND")
        call(
            "POST",
            "${scope.path}/boms",
            scope.editor,
            scope.version,
            mapOf("rootPartId" to foreign["id"].asText(), "rootPartRevisionId" to foreign["revision"]["revisionId"].asText()),
        ).expect(404, "NOT_FOUND")

        val bom = write(
            scope,
            "POST",
            "/boms",
            mapOf("rootPartId" to part["id"].asText(), "rootPartRevisionId" to part["revision"]["revisionId"].asText()),
            scope.editor,
            201,
        )
        call(
            "PUT",
            "${scope.path}/boms/${bom["id"].asText()}",
            scope.editor,
            scope.version,
            mapOf(
                "rootPartRevisionId" to part["revision"]["revisionId"].asText(),
                "lines" to listOf(
                    mapOf(
                        "sortNo" to 1,
                        "childPartId" to foreign["id"].asText(),
                        "childPartRevisionId" to foreign["revision"]["revisionId"].asText(),
                        "quantity" to "1",
                        "unit" to "EA",
                    ),
                ),
            ),
        ).expect(404, "NOT_FOUND")

        call("GET", scope.path + "/parts", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "${scope.path}/parts/${part["id"].asText()}", other.editor).expect(403, "FORBIDDEN")
        call(
            "POST",
            scope.path + "/parts",
            scope.outsider,
            scope.version,
            mapOf("number" to "P-599", "name" to "침입", "unit" to "EA"),
        ).expect(403, "FORBIDDEN")
        val admin = login(SystemRole.ADMIN)
        assertThat(call("GET", scope.path + "/parts", admin).expect(200)["items"].map { it["number"].asText() })
            .contains("P-500")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    @Test
    fun `PART-06 실패한 쓰기는 상태·감사·scopeVersion을 모두 롤백`() {
        val part = createPart("P-600")
        val partId = part["id"].asText()
        val beforeVersion = scope.version
        val beforeAudit = get(scope, "/audit")["items"].size()
        call(
            "PUT",
            "${scope.path}/parts/$partId",
            scope.editor,
            scope.version,
            mapOf("name" to " ", "unit" to "EA"),
        ).expect(400, "INVALID_INPUT")
        call(
            "POST",
            scope.path + "/parts",
            scope.editor,
            scope.version,
            mapOf("number" to "P-600", "name" to "중복", "unit" to "EA"),
        ).expect(409, "DUPLICATE")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(beforeVersion)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(beforeAudit)
        assertThat(get(scope, "/parts/$partId")["item"]["name"].asText()).isEqualTo("품목 P-600")
    }

    @Test
    fun `400 401 403 404 405 409 매핑과 If-Match 규칙을 지킨다`() {
        val part = createPart("P-700")
        val partId = part["id"].asText()
        call("GET", scope.path + "/parts", null).expect(401, "UNAUTHENTICATED")
        call("GET", "/pdm/scopes/none/parts", scope.viewer).expect(404, "NOT_FOUND")
        call("POST", scope.path + "/parts", scope.editor, null, mapOf("number" to "P-701", "name" to "x", "unit" to "EA"))
            .expect(400, "INVALID_INPUT")
            .also { assertThat(it["violations"][0]["code"].asText()).isEqualTo("IF_MATCH_REQUIRED") }
        call(
            "POST",
            scope.path + "/parts",
            scope.editor,
            scope.version,
            mapOf("number" to "P-701", "name" to "x", "unit" to "EA"),
        ).expect(201)
        scope.version++
        val target = write(scope, "POST", "/parts", mapOf("number" to "P-702", "name" to "x", "unit" to "EA"), scope.editor, 201)
        val badHeader = call(
            "PUT",
            "${scope.path}/parts/${target["id"].asText()}",
            scope.editor,
            scope.version - 1,
            mapOf("name" to "x", "unit" to "EA"),
        )
        badHeader.expect(409, "STALE_VERSION")
        call("PATCH", "${scope.path}/parts/${target["id"].asText()}", scope.editor).expect(405, "METHOD_NOT_ALLOWED")
        call("PUT", "${scope.path}/parts/${target["id"].asText()}", scope.editor, null, mapOf("name" to "x", "unit" to "EA"))
            .expect(400, "INVALID_INPUT")
        call("POST", scope.path + "/parts", scope.editor, scope.version, mapOf("number" to "P-703"))
            .expect(400, "INVALID_INPUT")
            .also { assertThat(it["violations"][0]["code"].asText()).isEqualTo("REQUIRED") }
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    private fun createPart(number: String): com.fasterxml.jackson.databind.JsonNode =
        write(
            scope,
            "POST",
            "/parts",
            mapOf("number" to number, "name" to "품목 $number", "description" to "설명", "unit" to "EA"),
            scope.editor,
            201,
        )

    private fun releaseRevision(revisionId: String) {
        val actor = users.findActiveActor(scope.editor)!!
        TransactionTemplate(txManager).execute {
            revisions.transition(revisionId, LifecycleState.IN_REVIEW, PdmRefs.scope(scope.id), actor)
            revisions.transition(revisionId, LifecycleState.RELEASED, PdmRefs.scope(scope.id), actor)
        }
    }
}
