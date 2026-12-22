package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.approval.ApprovalQueryService
import studio.plm.core.audit.AuditLogService
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PdmRefs
import java.sql.Timestamp
import java.time.Instant

/** 최종 판정 회귀: 진행 중 ECO 소유자 보호(W1-1 B)와 활성 체크아웃 문서의 원자적 릴리스 거절(B-2). */
@PdmIntegrationTest
class EcoOwnershipRegressionTest(
    @Autowired private val revisions: RevisionService,
    @Autowired private val audit: AuditLogService,
    @Autowired private val approvals: ApprovalQueryService,
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val txManager: PlatformTransactionManager,
) : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `W1-1 진행 중 ECO 소유 편집자는 VIEWER 강등과 해제가 거절되고 정상 종료 후 해제된다`() {
        val part = createPart("W11-PART")
        val eco = createEco("ECO-W11", listOf(item("PART", part)))
        val ecoId = eco["id"].asText()
        val submitted = submit(ecoId, listOf(scope.approver))
        val approvalId = submitted["lastApprovalId"].asText()
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/parts/${part["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("IN_REVIEW")

        val version = scope.version
        val demoted = call(
            "PUT", "${scope.path}/members/${uid(scope.editor)}", scope.manager, version, mapOf("role" to "VIEWER"),
        ).expect(409, "REFERENCE_IN_USE")
        assertThat(demoted["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_DRAFTS")
        val removed = call("DELETE", "${scope.path}/members/${uid(scope.editor)}", scope.manager, version).expect(409, "REFERENCE_IN_USE")
        assertThat(removed["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_DRAFTS")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)
        val member = get(scope, "/members")["items"].single { it["userId"].asText() == uid(scope.editor) }
        assertThat(member["role"].asText()).isEqualTo("EDITOR")

        decide(approvalId, "approve", scope.approver).expect(200)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/parts/${part["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")

        val deleted = write(scope, "DELETE", "/members/${uid(scope.editor)}", null, scope.manager)
        assertThat(deleted["id"].asText()).isEqualTo(uid(scope.editor))
        assertThat(get(scope, "/members")["items"].map { it["userId"].asText() }).doesNotContain(uid(scope.editor))
    }

    @Test
    fun `B-2-01 타인 체크아웃 중 ECO 상신은 원자적으로 거절되고 해소 후 정상 발행과 새 개정 체크인이 된다`() {
        val doc = createDocument("DOC-B2-01")
        val docId = doc["id"].asText()
        val docRevisionId = doc["revision"]["revisionId"].asText()
        write(scope, "POST", "/documents/$docId/checkout", null, scope.editor2)
        assertThat(get(scope, "/documents/$docId")["item"]["checkout"]["userId"].asText()).isEqualTo(uid(scope.editor2))

        val eco = createEco("ECO-B2-01", listOf(item("DOCUMENT", doc)))
        val ecoId = eco["id"].asText()
        val version = scope.version
        val auditBefore = get(scope, "/audit")["items"].size()
        val rejected = call(
            "POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, version,
            mapOf("approverIds" to listOf(uid(scope.approver))),
        ).expect(409, "RELEASE_BLOCKED")
        assertThat(rejected["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_CHECKOUTS")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(auditBefore)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("DRAFT")
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(get(scope, "/documents/$docId")["item"]["checkout"]["userId"].asText()).isEqualTo(uid(scope.editor2))
        assertThat(get(scope, "/ecns")["items"]).isEmpty()

        write(scope, "POST", "/documents/$docId/cancel-checkout", null, scope.editor2)
        assertThat(get(scope, "/documents/$docId")["item"]["checkout"].isNull).isTrue()
        val approvalId = submit(ecoId, listOf(scope.approver))["lastApprovalId"].asText()
        decide(approvalId, "approve", scope.approver).expect(200)
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["revisionId"].asText()).isEqualTo(docRevisionId)
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/ecns")["items"]).hasSize(1)

        val created = write(scope, "POST", "/documents/$docId/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        assertThat(created["revision"]["revisionLabel"].asText()).isEqualTo("B")
        assertThat(created["revision"]["iteration"].asInt()).isEqualTo(1)
        assertThat(created["revision"]["state"].asText()).isEqualTo("IN_WORK")
        write(scope, "POST", "/documents/$docId/checkout", null, scope.editor2)
        val uploaded = upload(
            scope.path + "/documents/$docId/checkin", scope.editor2, scope.version,
            org.springframework.mock.web.MockMultipartFile("file", "b.txt", "text/plain", "b-content".toByteArray()),
        ).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
        assertThat(uploaded["result"]["revision"]["revisionLabel"].asText()).isEqualTo("B")
        assertThat(uploaded["result"]["file"]["fileName"].asText()).isEqualTo("b.txt")
        assertThat(uploaded["result"]["checkout"].isNull).isTrue()
    }

    @Test
    fun `B-2-02 최종 승인 때 활성 체크아웃이 있으면 전체 무변경 롤백되고 해소 후 정상 발행된다`() {
        val part = createPart("B202-PART")
        val doc = createDocument("DOC-B2-02")
        val eco = createEco("ECO-B2-02", listOf(item("PART", part), item("DOCUMENT", doc)))
        val ecoId = eco["id"].asText()
        val approvalId = submit(ecoId, listOf(scope.approver, scope.approver2))["lastApprovalId"].asText()
        decide(approvalId, "approve", scope.approver).expect(200)

        val docId = doc["id"].asText()
        val docRevisionId = doc["revision"]["revisionId"].asText()
        val partRevisionId = part["revision"]["revisionId"].asText()
        jdbc.update(
            "insert into pdm_document_checkout (document_id, user_id, checked_out_at, base_revision_id) values (?, ?, ?, ?)",
            docId, uid(scope.editor2), Timestamp.from(Instant.now()), docRevisionId,
        )
        val before = snapshot(ecoId, approvalId, partRevisionId, docRevisionId)
        assertThat(before.ecoStatus).isEqualTo("IN_REVIEW")
        assertThat(before.partState).isEqualTo("IN_REVIEW")
        assertThat(before.docState).isEqualTo("IN_REVIEW")
        assertThat(before.approvalStatus).isEqualTo("PENDING")
        assertThat(before.approvalSeq).isEqualTo(2)
        assertThat(before.steps).containsExactly("APPROVED", "PENDING")
        assertThat(before.ecnCount).isZero()

        val failed = decide(approvalId, "approve", scope.approver2, comment = "최종 승인 시도")
        failed.expect(409, "RELEASE_BLOCKED")
        assertThat(failed.json["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_CHECKOUTS")

        val after = snapshot(ecoId, approvalId, partRevisionId, docRevisionId)
        assertThat(after).isEqualTo(before)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/parts/${part["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecns")["items"]).isEmpty()

        write(scope, "POST", "/documents/$docId/cancel-checkout", null, scope.editor2)
        assertThat(get(scope, "/documents/$docId")["item"]["checkout"].isNull).isTrue()
        decide(approvalId, "approve", scope.approver2, comment = "체크아웃 해소 후 최종 승인").expect(200)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/parts/${part["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/ecns")["items"]).hasSize(1)
    }

    private data class Snapshot(
        val scopeVersion: Long,
        val ecoStatus: String,
        val partState: String,
        val docState: String,
        val ecnCount: Long,
        val auditCount: Int,
        val approvalStatus: String,
        val approvalSeq: Int,
        val steps: List<String>,
    )

    private fun createDocument(number: String): JsonNode = write(
        scope, "POST", "/documents", mapOf("number" to number, "title" to "회귀 문서"), scope.editor, 201,
    )

    private fun createPart(number: String): JsonNode = write(
        scope, "POST", "/parts",
        mapOf("number" to number, "name" to "회귀 품목", "description" to "설명", "unit" to "EA"),
        scope.editor, 201,
    )

    private fun item(type: String, node: JsonNode) = mapOf(
        "entityType" to type,
        "entityId" to node["id"].asText(),
        "toRevisionId" to node["revision"]["revisionId"].asText(),
    )

    private fun createEco(number: String, items: List<Map<String, Any?>>): JsonNode {
        val eco = write(
            scope, "POST", "/ecos",
            mapOf("number" to number, "title" to "회귀 ECO", "reason" to "검증"),
            scope.editor, 201,
        )
        write(
            scope, "PUT", "/ecos/${eco["id"].asText()}",
            mapOf("title" to "회귀 ECO", "reason" to "검증", "items" to items),
            scope.editor,
        )
        return eco
    }

    private fun submit(ecoId: String, approvers: List<String>): JsonNode = write(
        scope, "POST", "/ecos/$ecoId/submit",
        mapOf("approverIds" to approvers.map { uid(it) }),
        scope.editor,
    )

    private fun decide(approvalId: String, action: String, login: String, comment: String? = null): PdmReply {
        val body = if (comment == null) emptyMap<String, Any>() else mapOf("comment" to comment)
        val reply = call("POST", "/approvals/$approvalId/$action", login, scope.version, body)
        if (reply.status == 200) scope.version = reply.json["projectVersion"].asLong()
        return reply
    }

    private fun snapshot(ecoId: String, approvalId: String, partRevisionId: String, docRevisionId: String): Snapshot {
        val editor: Actor = requireNotNull(users.findActiveActor(scope.editor))
        val reader = TransactionTemplate(txManager).apply {
            propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
            isReadOnly = true
        }
        return requireNotNull(
            reader.execute {
                val approval = approvals.get(approvalId, editor).approval
                Snapshot(
                    scopeVersion = requireNotNull(jdbc.queryForObject("select version from pdm_scope where id = ?", java.lang.Long::class.java, scope.id)).toLong(),
                    ecoStatus = requireNotNull(jdbc.queryForObject("select status from pdm_eco where id = ?", String::class.java, ecoId)),
                    partState = revisions.findAll(listOf(partRevisionId)).getValue(partRevisionId).lifecycleState.name,
                    docState = revisions.findAll(listOf(docRevisionId)).getValue(docRevisionId).lifecycleState.name,
                    ecnCount = requireNotNull(jdbc.queryForObject("select count(*) from pdm_ecn where eco_id = ?", java.lang.Long::class.java, ecoId)).toLong(),
                    auditCount = audit.list(PdmRefs.scope(scope.id)).size,
                    approvalStatus = approval.status.name,
                    approvalSeq = approval.currentSeq,
                    steps = approval.steps.map { it.status.name },
                )
            },
        )
    }
}
