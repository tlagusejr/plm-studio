package studio.plm.it.pdm.vault

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.context.annotation.Primary
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.context.TestPropertySource
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.CoreAuditLogRepository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.time.Clock

/** 정책을 켠 범위에서 MANAGER가 남의 체크아웃 한 건을 푸는 계약. */
@PdmIntegrationTest
@TestPropertySource(properties = ["plm.pdm.policy.checkout-recovery-scopes=*"])
@Import(CheckoutRecoveryHttpTest.Config::class)
class CheckoutRecoveryHttpTest : PdmFixture() {
    @Autowired lateinit var audit: RecoveryAudit
    private lateinit var scope: Scope
    private lateinit var id: String
    private val path get() = "/documents/$id"

    @BeforeEach
    fun setUp() {
        scope = newScope()
        id = write(scope, "POST", "/documents", mapOf("number" to "DOC-R", "title" to "도면"), scope.editor, 201)["id"].asText()
        write(scope, "POST", "$path/checkout", null, scope.editor)
        val saved = upload(scope.path + "$path/checkin", scope.editor, scope.version, MockMultipartFile("file", "a.txt", "text/plain", CONTENT)).expect(200)
        scope.version = saved["scopeVersion"].asLong()
        write(scope, "POST", "$path/checkout", null, scope.editor)
    }

    private fun item(): JsonNode = get(scope, path)["item"]

    private fun body(vararg changes: Pair<String, Any?>): Map<String, Any?> {
        val checkout = item()["checkout"]
        return mapOf(
            "holderId" to checkout["userId"].asText(),
            "baseRevisionId" to checkout["baseRevisionId"].asText(),
            "checkedOutAt" to checkout["checkedOutAt"].asText(),
            "reason" to "퇴사자 체크아웃 정리",
            "confirmNumber" to "DOC-R",
        ) + changes
    }

    private fun recover(body: Map<String, Any?>, login: String = scope.manager, version: Long = scope.version): PdmReply =
        call("POST", "${scope.path}$path/recover-checkout", login, version, body)

    private fun assertUntouched(run: () -> Unit) {
        val before = Triple(get(scope, path), get(scope, "$path/revisions"), get(scope, "/audit"))
        run()
        assertThat(Triple(get(scope, path), get(scope, "$path/revisions"), get(scope, "/audit"))).isEqualTo(before)
    }

    @Test
    fun `MANAGER가 사유와 함께 풀면 파일과 개정은 그대로이고 다시 체크아웃할 수 있다`() {
        assertThat(get(scope)["policies"]["checkoutRecovery"].asBoolean()).isTrue()
        val before = item()
        val history = get(scope, "$path/revisions")["items"]
        val recovered = write(scope, "POST", "$path/recover-checkout", body(), scope.manager)
        assertThat(recovered["checkout"].isNull).isTrue()
        assertThat(recovered["file"]).isEqualTo(before["file"])
        assertThat(recovered["ownerId"]).isEqualTo(before["ownerId"])
        assertThat(get(scope, "$path/revisions")["items"]).isEqualTo(history)
        val content = call("GET", "${scope.path}$path/revisions/${before["latestRevisionId"].asText()}/content", scope.viewer)
        assertThat(content.raw.contentAsByteArray).isEqualTo(CONTENT)

        val record = get(scope, "/audit")["items"].single { it["action"].asText() == "PDM_DOCUMENT_CHECKOUT_RECOVERED" }
        assertThat(record["actorId"].asText()).isEqualTo(uid(scope.manager))
        assertThat(record["beforeState"].asText()).contains(uid(scope.editor), before["latestRevisionId"].asText())
        assertThat(record["afterState"].asText()).contains("퇴사자 체크아웃 정리")

        recover(body0()).expect(409, "INVALID_TRANSITION")
        // 이전 보유자의 낡은 체크인은 거절되고 새 보유자는 그대로 작업한다.
        call("POST", "${scope.path}$path/cancel-checkout", scope.editor, scope.version).expect(409, "INVALID_TRANSITION")
        write(scope, "POST", "$path/checkout", null, scope.editor2)
    }

    private fun body0() = mapOf(
        "holderId" to uid(scope.editor), "baseRevisionId" to item()["latestRevisionId"].asText(),
        "checkedOutAt" to "2026-12-23T00:00:00Z", "reason" to "사유", "confirmNumber" to "DOC-R",
    )

    @Test
    fun `MANAGER가 아니면 정책이 켜져 있어도 거절한다`() {
        val request = body()
        val admin = login(SystemRole.ADMIN)
        assertUntouched {
            listOf(scope.editor, scope.editor2, scope.approver, scope.viewer, scope.outsider, admin).forEach { login ->
                // 권한을 버전보다 먼저 판정한다.
                recover(request, login, scope.version - 1).expect(403, "FORBIDDEN")
            }
            recover(request, version = scope.version - 1).expect(409, "STALE_VERSION")
        }
        val other = newScope()
        call("POST", "${other.path}$path/recover-checkout", other.manager, other.version, request).expect(404, "NOT_FOUND")
    }

    @Test
    fun `사유와 확인 번호가 없거나 본 체크아웃과 다르면 아무것도 바꾸지 않는다`() {
        assertUntouched {
            listOf("reason" to "  ", "reason" to "가".repeat(501), "confirmNumber" to "DOC-X", "confirmNumber" to "").forEach {
                recover(body(it)).expect(400, "INVALID_INPUT")
            }
            listOf("holderId" to uid(scope.editor2), "baseRevisionId" to "other", "checkedOutAt" to "2026-12-23T00:00:00Z").forEach {
                recover(body(it)).expect(409, "STALE_VERSION")
            }
        }
        recover(body("reason" to "가".repeat(500), "confirmNumber" to " doc-r ")).expect(200)
    }

    @Test
    fun `본인의 체크아웃은 복구가 아니라 취소로만 푼다`() {
        write(scope, "POST", "$path/cancel-checkout", null, scope.editor)
        write(scope, "POST", "$path/checkout", null, scope.manager)
        assertUntouched { recover(body()).expect(409, "INVALID_TRANSITION") }
    }

    @Test
    fun `감사 기록에 실패하면 체크아웃과 버전이 그대로다`() {
        val request = body()
        assertUntouched {
            audit.fail = true
            try {
                recover(request).expect(500, "INTERNAL_ERROR")
            } finally {
                audit.fail = false
            }
        }
        recover(request).expect(200)
    }

    @Test
    fun `동시에 두 번 풀어도 한 번만 성공한다`() {
        val request = body()
        val version = scope.version
        val replies = race({ recover(request, version = version) }, { recover(request, version = version) })
        assertThat(replies.map { it.status }).containsExactlyInAnyOrder(200, 409)
        assertThat(get(scope, "/audit")["items"].count { it["action"].asText() == "PDM_DOCUMENT_CHECKOUT_RECOVERED" }).isOne()
    }

    class RecoveryAudit(logs: CoreAuditLogRepository, clock: Clock) : AuditLogService(logs, clock) {
        var fail = false
        override fun record(actorId: String, scope: ScopeRef, subject: ExternalArtifactRef, action: String, beforeState: String?, afterState: String?) {
            super.record(actorId, scope, subject, action, beforeState, afterState)
            check(!fail || action != "PDM_DOCUMENT_CHECKOUT_RECOVERED") { "시험용 감사 실패" }
        }
    }

    @TestConfiguration
    class Config {
        @Bean @Primary
        fun recoveryAudit(logs: CoreAuditLogRepository, clock: Clock) = RecoveryAudit(logs, clock)
    }

    private companion object {
        val CONTENT = "drawing".toByteArray()
    }
}
