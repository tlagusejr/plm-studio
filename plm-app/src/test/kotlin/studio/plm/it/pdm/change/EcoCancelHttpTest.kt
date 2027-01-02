package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.context.annotation.Primary
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.CoreAuditLogRepository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.io.File
import java.time.Clock
import java.util.UUID

/** 선택 마이그레이션과 정책을 모두 켠 격리 H2에서 쓰지 않은 ECO 취소와 ECR 재사용을 확인한다. */
@PdmIntegrationTest
@Import(EcoCancelHttpTest.Config::class)
class EcoCancelHttpTest : PdmFixture() {
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var audit: CancelAudit
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    private fun eco(number: String) = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "변경"), scope.editor, 201)["id"].asText()

    private fun body(number: String, reason: String = "방향 변경") = mapOf("reason" to reason, "confirmNumber" to number)

    private fun cancel(ecoId: String, body: Map<String, Any?>, login: String = scope.editor, version: Long = scope.version): PdmReply =
        call("POST", "${scope.path}/ecos/$ecoId/cancel", login, version, body)

    private fun item(suffix: String): JsonNode = get(scope, suffix)["item"]

    private fun decide(approvalId: String, action: String, body: Map<String, String> = emptyMap()) {
        val reply = call("POST", "/approvals/$approvalId/$action", scope.approver, scope.version, body).expect(200)
        scope.version = reply["projectVersion"].asLong()
    }

    private fun submit(path: String): String =
        write(scope, "POST", "$path/submit", mapOf("approverIds" to listOf(uid(scope.approver))))["lastApprovalId"].asText()

    private fun part(number: String) =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to "품목", "unit" to "EA"), scope.editor, 201)

    private fun putItem(ecoId: String, part: JsonNode?) = write(
        scope, "PUT", "/ecos/$ecoId",
        mapOf(
            "title" to "변경",
            "items" to listOfNotNull(part).map { mapOf("entityType" to "PART", "entityId" to it["id"].asText(), "toRevisionId" to it["latestRevisionId"].asText()) },
        ),
    )

    private fun approvedEcr(): String {
        val part = part("P-${UUID.randomUUID().toString().take(8)}")
        val release = eco("REL-${UUID.randomUUID().toString().take(8)}")
        putItem(release, part)
        decide(submit("/ecos/$release"), "approve")
        val id = write(scope, "POST", "/ecrs", mapOf("number" to "ECR-1", "title" to "요청", "reason" to "강도 부족"), scope.editor, 201)["id"].asText()
        val target = mapOf("entityType" to "PART", "entityId" to part["id"].asText(), "revisionId" to part["latestRevisionId"].asText())
        write(scope, "PUT", "/ecrs/$id", mapOf("title" to "요청", "reason" to "강도 부족", "items" to listOf(target)))
        decide(submit("/ecrs/$id"), "approve")
        return id
    }

    private fun assertRefused(ecoId: String, number: String, code: String = "INVALID_TRANSITION") {
        val before = Triple(get(scope, "/ecos"), get(scope, "/ecrs"), get(scope, "/audit"))
        cancel(ecoId, body(number)).expect(409, code)
        assertThat(Triple(get(scope, "/ecos"), get(scope, "/ecrs"), get(scope, "/audit"))).isEqualTo(before)
    }

    @Test
    fun `쓰지 않은 ECO를 취소하면 승인된 ECR로 새 ECO를 만들고 이전 연결은 이력에 남는다`() {
        val ecr = approvedEcr()
        val approvedView = item("/ecrs/$ecr")
        val first = write(scope, "POST", "/ecrs/$ecr/eco", mapOf("number" to "ECO-OLD"), scope.editor, 201)["id"].asText()
        call("POST", "${scope.path}/ecrs/$ecr/eco", scope.editor, scope.version, mapOf("number" to "ECO-NEW")).expect(409, "INVALID_TRANSITION")

        val cancelled = write(scope, "POST", "/ecos/$first/cancel", body("ECO-OLD"))
        assertThat(cancelled["status"].asText()).isEqualTo("CANCELLED")
        assertThat(cancelled["ecrId"].asText()).isEqualTo(ecr)
        assertThat(cancelled["cancellation"]["reason"].asText()).isEqualTo("방향 변경")
        assertThat(cancelled["cancellation"]["cancelledBy"].asText()).isEqualTo(uid(scope.editor))

        val reopened = item("/ecrs/$ecr")
        listOf("status", "number", "title", "reason", "draftRevision", "items", "lastApprovalId", "ownerId").forEach {
            assertThat(reopened[it]).describedAs(it).isEqualTo(approvedView[it])
        }
        assertThat(reopened["ecoId"].isNull).isTrue()
        assertThat(reopened["cancelledEcos"].map { it["ecoNumber"].asText() }).containsExactly("ECO-OLD")

        // 번호는 이력에 남으므로 다시 쓰지 못한다.
        call("POST", "${scope.path}/ecrs/$ecr/eco", scope.editor, scope.version, mapOf("number" to "ECO-OLD")).expect(409, "DUPLICATE")
        val second = write(scope, "POST", "/ecrs/$ecr/eco", mapOf("number" to "ECO-NEW"), scope.editor, 201)["id"].asText()
        assertThat(item("/ecrs/$ecr")["ecoId"].asText()).isEqualTo(second)
        assertThat(item("/ecos/$first")["ecrId"].asText()).isEqualTo(ecr)
        assertThat(item("/ecos/$second")["ecrId"].asText()).isEqualTo(ecr)
        call("POST", "${scope.path}/ecrs/$ecr/eco", scope.editor, scope.version, mapOf("number" to "ECO-3")).expect(409, "INVALID_TRANSITION")

        val actions = get(scope, "/audit")["items"].map { it["action"].asText() }
        assertThat(actions.count { it == "PDM_ECO_CANCELLED" }).isOne()
        assertThat(actions.count { it == "PDM_ECR_ECO_UNLINKED" }).isOne()
        assertThat(actions.count { it == "PDM_ECR_ECO_LINKED" }).isEqualTo(2)
    }

    @Test
    fun `취소한 ECO는 목록과 상세에 남고 편집 상신 소유자 변경 재취소를 거절한다`() {
        val id = eco("ECO-END")
        write(scope, "POST", "/ecos/$id/cancel", body("ECO-END"))
        assertThat(get(scope, "/ecos")["items"].single()["status"].asText()).isEqualTo("CANCELLED")
        call("PUT", "${scope.path}/ecos/$id", scope.editor, scope.version, mapOf("title" to "수정", "items" to emptyList<Any>())).expect(409, "INVALID_TRANSITION")
        call("POST", "${scope.path}/ecos/$id/submit", scope.editor, scope.version, mapOf("approverIds" to listOf(uid(scope.approver)))).expect(409, "INVALID_TRANSITION")
        call("PUT", "${scope.path}/owners/ECO/$id", scope.manager, scope.version, mapOf("ownerId" to uid(scope.editor2))).expect(409, "INVALID_TRANSITION")
        assertRefused(id, "ECO-END")
        // 남은 일이 아니므로 작성자의 멤버 해제를 막지 않는다.
        write(scope, "DELETE", "/members/${uid(scope.editor)}", null, scope.manager)
    }

    @Test
    fun `대상이 있거나 상신한 적이 있거나 발행된 ECO는 취소하지 않는다`() {
        val id = eco("ECO-USED")
        putItem(id, part("P-USED"))
        assertRefused(id, "ECO-USED")
        val approval = submit("/ecos/$id")
        assertRefused(id, "ECO-USED")
        decide(approval, "reject", mapOf("comment" to "보완"))
        putItem(id, null)
        // 대상을 비워도 반려된 결재의 근거가 남아 있다.
        assertRefused(id, "ECO-USED")

        val issued = eco("ECO-ISSUED")
        putItem(issued, part("P-ISSUED"))
        decide(submit("/ecos/$issued"), "approve")
        assertRefused(issued, "ECO-ISSUED")
    }

    @Test
    fun `다른 업무가 가리키는 ECO는 어디인지 알리지 않고 거절한다`() {
        val id = eco("ECO-LINKED")
        jdbc.update(
            "insert into core_module_link (id, source_module, source_type, source_id, relation, target_module, target_type, target_id, pin_policy, target_revision_id, version, created_at, updated_at) " +
                "values (?, 'PMS', 'TASK', 'hidden-task', 'RELATES', 'PDM', 'ECO', ?, 'LATEST', null, 0, now(6), now(6))",
            UUID.randomUUID().toString(), id,
        )
        assertRefused(id, "ECO-LINKED", "REFERENCE_IN_USE")
        assertThat(cancel(id, body("ECO-LINKED")).json.toString()).doesNotContain("hidden-task", "PMS")
    }

    @Test
    fun `초안 소유자만 취소하고 부재한 소유자의 ECO는 넘겨받은 뒤 취소한다`() {
        val id = eco("ECO-OWN")
        listOf(scope.manager, scope.editor2, scope.approver, scope.viewer, scope.outsider).forEach {
            cancel(id, body("ECO-OWN"), it, scope.version - 1).expect(403, "FORBIDDEN")
        }
        cancel(id, body("ECO-OWN"), version = scope.version - 1).expect(409, "STALE_VERSION")
        cancel("missing", body("ECO-OWN")).expect(404, "NOT_FOUND")
        listOf(body("ECO-OTHER"), body("ECO-OWN", " "), body("ECO-OWN", "가".repeat(501))).forEach { cancel(id, it).expect(400, "INVALID_INPUT") }
        assertThat(item("/ecos/$id")["status"].asText()).isEqualTo("DRAFT")

        write(scope, "PUT", "/owners/ECO/$id", mapOf("ownerId" to uid(scope.manager)), scope.manager)
        write(scope, "POST", "/ecos/$id/cancel", body("ECO-OWN"), scope.manager)
    }

    @Test
    fun `ECR 해제 기록에 실패하면 취소 이력과 연결까지 모두 되돌린다`() {
        val ecr = approvedEcr()
        val id = write(scope, "POST", "/ecrs/$ecr/eco", mapOf("number" to "ECO-ROLL"), scope.editor, 201)["id"].asText()
        audit.fail = true
        try {
            cancel(id, body("ECO-ROLL")).expect(500, "INTERNAL_ERROR")
        } finally {
            audit.fail = false
        }
        assertThat(item("/ecos/$id")["status"].asText()).isEqualTo("DRAFT")
        assertThat(item("/ecrs/$ecr")["ecoId"].asText()).isEqualTo(id)
        assertThat(jdbc.queryForObject("select count(*) from pdm_eco_cancellation where eco_id = ?", Int::class.java, id)).isZero()
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        cancel(id, body("ECO-ROLL")).expect(200)
    }

    @Test
    fun `같은 버전의 동시 취소는 한 번만 성공하고 범위 ECO ECR 순으로 잠근다`() {
        val id = eco("ECO-RACE")
        val version = scope.version
        val replies = race({ cancel(id, body("ECO-RACE"), version = version) }, { cancel(id, body("ECO-RACE"), version = version) })
        assertThat(replies.map { it.status }).containsExactlyInAnyOrder(200, 409)
        scope.version = version + 1

        val ecr = approvedEcr()
        val linked = write(scope, "POST", "/ecrs/$ecr/eco", mapOf("number" to "ECO-LOCK"), scope.editor, 201)["id"].asText()
        val captured = sql.capture { cancel(linked, body("ECO-LOCK")).expect(200) }
        val tables = listOf("pdm_scope", "pdm_ecr", "pdm_eco")
        assertThat(captured.statements.filter { it.isForUpdate }.map { statement -> tables.single { statement.touches(it) } })
            .containsExactly("pdm_scope", "pdm_eco", "pdm_ecr")
    }

    class CancelAudit(logs: CoreAuditLogRepository, clock: Clock) : AuditLogService(logs, clock) {
        var fail = false
        override fun record(actorId: String, scope: ScopeRef, subject: ExternalArtifactRef, action: String, beforeState: String?, afterState: String?) {
            super.record(actorId, scope, subject, action, beforeState, afterState)
            check(!fail || action != "PDM_ECR_ECO_UNLINKED") { "시험용 감사 실패" }
        }
    }

    @TestConfiguration
    class Config {
        @Bean @Primary
        fun cancelAudit(logs: CoreAuditLogRepository, clock: Clock) = CancelAudit(logs, clock)
    }

    companion object {
        @JvmStatic @DynamicPropertySource
        fun settings(registry: DynamicPropertyRegistry) {
            val optional = File(System.getProperty("plm.repo.root"), "docs/pdm/optional/eco-cancel").path
            registry.add("spring.flyway.locations") {
                "classpath:db/migration/core,classpath:db/migration/pms,classpath:db/migration/pdm,filesystem:$optional"
            }
            registry.add("plm.pdm.policy.eco-cancel-scopes") { "*" }
        }
    }
}
