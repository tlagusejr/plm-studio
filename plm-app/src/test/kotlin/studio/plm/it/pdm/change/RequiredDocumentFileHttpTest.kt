package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.context.TestPropertySource
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.EcoItemView

/** 파일 없는 문서 개정의 표시. 정책과 무관하게 언제나 보인다. */
abstract class DocumentFileFixture : PdmFixture() {
    protected lateinit var scope: Scope

    @BeforeEach
    fun createScope() {
        scope = newScope()
    }

    protected fun document(number: String, file: Boolean): JsonNode {
        val id = write(scope, "POST", "/documents", mapOf("number" to number, "title" to "도면"), scope.editor, 201)["id"].asText()
        if (file) checkin(id)
        return get(scope, "/documents/$id")["item"]
    }

    protected fun checkin(id: String) {
        write(scope, "POST", "/documents/$id/checkout", null)
        val saved = upload("${scope.path}/documents/$id/checkin", scope.editor, scope.version, MockMultipartFile("file", "a.txt", "text/plain", byteArrayOf(1)))
        scope.version = saved.expect(200)["scopeVersion"].asLong()
    }

    protected fun eco(number: String, vararg documents: JsonNode): JsonNode {
        val id = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "변경"), scope.editor, 201)["id"].asText()
        val items = documents.map { mapOf("entityType" to "DOCUMENT", "entityId" to it["id"].asText(), "toRevisionId" to it["latestRevisionId"].asText()) }
        return write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items))
    }

    protected fun submit(eco: JsonNode) =
        call("POST", "${scope.path}/ecos/${eco["id"].asText()}/submit", scope.editor, scope.version, mapOf("approverIds" to listOf(uid(scope.approver))))
}

@PdmIntegrationTest
class OptionalDocumentFileHttpTest : DocumentFileFixture() {
    @Test
    fun `정책이 꺼져 있으면 파일 없는 문서도 발행되고 초안부터 ECN까지 파일 없음을 알린다`() {
        val eco = eco("ECO-FILE", document("DOC-NONE", false), document("DOC-FILE", true))
        assertThat(eco["items"].map { it["fileAttached"].asBoolean() }).containsExactly(false, true)
        val submitted = submit(eco).expect(200)
        scope.version = submitted["scopeVersion"].asLong()
        val approval = submitted["result"]["lastApprovalId"].asText()
        val evidence = get(scope, "/ecos/${eco["id"].asText()}/approvals/$approval/impact")["item"]["impact"]["items"]
        assertThat(evidence.associate { it["target"]["number"].asText() to it["target"]["fileAttached"].asBoolean() })
            .isEqualTo(mapOf("DOC-NONE" to false, "DOC-FILE" to true))
        val decided = call("POST", "/approvals/$approval/approve", scope.approver, scope.version, emptyMap<String, String>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
        assertThat(get(scope, "/ecns")["items"].single()["items"].map { it["fileAttached"].asBoolean() }).containsExactly(false, true)
    }

    @Test
    fun `품목은 값이 없고 이 필드가 없던 상신 기록도 그대로 읽는다`() {
        val part = write(scope, "POST", "/parts", mapOf("number" to "P-1", "name" to "부품", "unit" to "EA"), scope.editor, 201)
        val id = write(scope, "POST", "/ecos", mapOf("number" to "ECO-P", "title" to "변경"), scope.editor, 201)["id"].asText()
        val item = mapOf("entityType" to "PART", "entityId" to part["id"].asText(), "toRevisionId" to part["latestRevisionId"].asText())
        val saved = write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to listOf(item)))
        assertThat(saved["items"][0]["fileAttached"].isNull).isTrue()

        val old = """{"entityType":"DOCUMENT","entityId":"d","number":"D","name":"도면","usage":null,"from":null,
            "to":{"revisionId":"r","revisionLabel":"A","iteration":1,"state":"IN_REVIEW"}}"""
        assertThat(mapper.readValue(old, EcoItemView::class.java).fileAttached).isNull()
    }
}

@PdmIntegrationTest
@TestPropertySource(properties = ["plm.pdm.policy.required-file-scopes=*"])
class RequiredDocumentFileHttpTest : DocumentFileFixture() {
    @Autowired lateinit var jdbc: JdbcTemplate

    private fun assertMissing(reply: JsonNode, vararg documents: JsonNode) {
        assertThat(reply["violations"].map { it["code"].asText() }).containsOnly("DOCUMENT_FILE_REQUIRED")
        assertThat(reply["violations"].map { it["field"].asText() }).containsOnly("items")
        assertThat(reply["violations"].map { it["entityId"].asText() }).containsExactlyInAnyOrderElementsOf(documents.map { it["id"].asText() })
    }

    @Test
    fun `상신은 파일 없는 문서마다 위반을 알리고 체크인하면 통과한다`() {
        val first = document("DOC-1", false)
        val second = document("DOC-2", false)
        val eco = eco("ECO-REQ", first, second, document("DOC-3", true))
        val before = get(scope, "/ecos/${eco["id"].asText()}")
        assertMissing(submit(eco).expect(409, "RELEASE_BLOCKED"), first, second)
        assertThat(get(scope, "/ecos/${eco["id"].asText()}")).isEqualTo(before)

        // 첫 체크인은 같은 개정에 파일을 붙이므로 ECO가 고정한 개정은 그대로다.
        checkin(first["id"].asText())
        checkin(second["id"].asText())
        submit(eco).expect(200)
    }

    @Test
    fun `상신 뒤 파일이 없는 상태가 되면 최종 승인도 같은 위반으로 거절한다`() {
        val document = document("DOC-F", true)
        val eco = eco("ECO-FINAL", document)
        val submitted = submit(eco).expect(200)
        scope.version = submitted["scopeVersion"].asLong()
        val approval = submitted["result"]["lastApprovalId"].asText()
        // 정책을 켜기 전에 파일 없이 상신된 결재를 재현한다.
        assertThat(jdbc.update("delete from core_file_meta where revision_id = ?", document["latestRevisionId"].asText())).isOne()

        val blocked = call("POST", "/approvals/$approval/approve", scope.approver, scope.version, emptyMap<String, String>())
        assertMissing(blocked.expect(409, "RELEASE_BLOCKED"), document)
        assertThat(get(scope, "/ecos/${eco["id"].asText()}")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecns")["items"]).isEmpty()
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        // 반려는 막지 않으므로 초안으로 돌려 파일을 체크인할 수 있다.
        call("POST", "/approvals/$approval/reject", scope.approver, scope.version, mapOf("comment" to "파일 누락")).expect(200)
    }
}
