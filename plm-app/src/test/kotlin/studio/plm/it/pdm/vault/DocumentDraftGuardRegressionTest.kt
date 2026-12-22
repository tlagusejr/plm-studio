package studio.plm.it.pdm.vault

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.mock.web.MockMultipartFile
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply

/** 최종 판정 회귀(B-1): 문서 멤버 가드는 과거 반복이 아니라 문서별 최신 개정의 활성 초안을 기준으로 본다. */
@PdmIntegrationTest
class DocumentDraftGuardRegressionTest : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `B-1 최신 A2 발행 뒤 남은 과거 A1 IN_WORK는 소유자 해제를 막지 않지만 활성 초안과 체크아웃은 보호한다`() {
        val doc = write(
            scope, "POST", "/documents",
            mapOf("number" to "DOC-B1-REGRESSION", "title" to "반복 문서"),
            scope.editor, 201,
        )
        val docId = doc["id"].asText()

        write(scope, "POST", "/documents/$docId/checkout", null, scope.editor)
        val first = checkin(docId, scope.editor, "a.txt", "first".toByteArray())
        assertThat(first["result"]["revision"]["revisionLabel"].asText()).isEqualTo("A")
        assertThat(first["result"]["revision"]["iteration"].asInt()).isEqualTo(1)

        write(scope, "POST", "/documents/$docId/checkout", null, scope.editor)
        val second = checkin(docId, scope.editor, "b.txt", "second".toByteArray())
        assertThat(second["result"]["revision"]["revisionLabel"].asText()).isEqualTo("A")
        assertThat(second["result"]["revision"]["iteration"].asInt()).isEqualTo(2)
        val latestRevisionId = second["result"]["latestRevisionId"].asText()
        assertThat(get(scope, "/documents/$docId/revisions")["items"].map { it["revision"]["state"].asText() })
            .containsExactly("IN_WORK", "IN_WORK")

        val before = scope.version
        val blockedDraft = call("DELETE", "${scope.path}/members/${uid(scope.editor)}", scope.manager, before).expect(409, "REFERENCE_IN_USE")
        assertThat(blockedDraft["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_DRAFTS")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)

        write(scope, "POST", "/documents/$docId/checkout", null, scope.editor2)
        val blockedCheckout = call("DELETE", "${scope.path}/members/${uid(scope.editor2)}", scope.manager, scope.version).expect(409, "REFERENCE_IN_USE")
        assertThat(blockedCheckout["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_CHECKOUTS")
        write(scope, "POST", "/documents/$docId/cancel-checkout", null, scope.editor2)
        assertThat(get(scope, "/documents/$docId")["item"]["checkout"].isNull).isTrue()

        val eco = write(
            scope, "POST", "/ecos",
            mapOf("number" to "ECO-B1-REGRESSION", "title" to "A.2 발행", "reason" to "과거 반복 정리"),
            scope.editor, 201,
        )
        val ecoId = eco["id"].asText()
        write(
            scope, "PUT", "/ecos/$ecoId",
            mapOf(
                "title" to "A.2 발행",
                "reason" to "과거 반복 정리",
                "items" to listOf(
                    mapOf("entityType" to "DOCUMENT", "entityId" to docId, "toRevisionId" to latestRevisionId),
                ),
            ),
            scope.editor,
        )
        val submitted = write(
            scope, "POST", "/ecos/$ecoId/submit",
            mapOf("approverIds" to listOf(uid(scope.approver))),
            scope.editor,
        )
        val approvalId = submitted["lastApprovalId"].asText()
        decide(approvalId, "approve", scope.approver).expect(200)

        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("RELEASED")
        val history = get(scope, "/documents/$docId/revisions")["items"]
        assertThat(history.map { "${it["revision"]["revisionLabel"].asText()}.${it["revision"]["iteration"].asText()}:${it["revision"]["state"].asText()}" })
            .containsExactly("A.2:RELEASED", "A.1:IN_WORK")

        val removed = write(scope, "DELETE", "/members/${uid(scope.editor)}", null, scope.manager)
        assertThat(removed["id"].asText()).isEqualTo(uid(scope.editor))
        assertThat(get(scope, "/members")["items"].map { it["userId"].asText() }).doesNotContain(uid(scope.editor))
    }

    private fun checkin(documentId: String, login: String, name: String, bytes: ByteArray): com.fasterxml.jackson.databind.JsonNode {
        val uploaded = upload(
            scope.path + "/documents/$documentId/checkin", login, scope.version,
            MockMultipartFile("file", name, "text/plain", bytes),
        ).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
        return uploaded
    }

    private fun decide(approvalId: String, action: String, login: String): PdmReply {
        val reply = call("POST", "/approvals/$approvalId/$action", login, scope.version, emptyMap<String, Any>())
        if (reply.status == 200) scope.version = reply.json["projectVersion"].asLong()
        return reply
    }
}
