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
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.ApprovalStepStatus
import studio.plm.core.audit.AuditLogService
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PdmRefs
import java.sql.Timestamp
import java.time.Instant
import java.util.UUID

/**
 * A+B 실제 조립 회귀. PART·BOM·DOCUMENT 실제 릴리스 대상과 실제 결재·개정·감사 빈만 사용하고 대역을 두지 않는다.
 * 실패 주입도 대역 교체가 아니라 실제 DB의 ECN 번호 유일 제약 충돌로 만든다.
 */
@PdmIntegrationTest
class MixedEcoHttpTest(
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
    fun `ECO-MIX-01 실제 PART BOM DOCUMENT 혼합 ECO는 중간 승인에 발행하지 않고 최종 승인에 일괄 발행하며 ECN은 하나다`() {
        val mixed = createMixed("MIX-01")
        val eco = createMixedEco("ECO-MIX-01", mixed)
        val ecoId = eco["id"].asText()
        val approvalId = submit(ecoId, listOf(scope.approver, scope.approver2))["lastApprovalId"].asText()

        assertThat(targetStates(mixed)).containsOnly("IN_REVIEW")
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecns")["items"]).isEmpty()

        val intermediate = decide(approvalId, "approve", scope.approver).expect(200)
        assertThat(intermediate["result"]["status"].asText()).isEqualTo("PENDING")
        assertThat(intermediate["result"]["currentSeq"].asInt()).isEqualTo(2)
        assertThat(intermediate["result"]["steps"].map { it["status"].asText() }).containsExactly("APPROVED", "PENDING")
        assertThat(targetStates(mixed)).containsOnly("IN_REVIEW")
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecos/$ecoId")["item"]["ecnId"].isNull).isTrue()
        assertThat(get(scope, "/ecns")["items"]).isEmpty()

        val finalDecision = decide(approvalId, "approve", scope.approver2, comment = "혼합 최종 승인").expect(200)
        assertThat(finalDecision["result"]["status"].asText()).isEqualTo("APPROVED")
        assertThat(targetStates(mixed)).containsOnly("RELEASED")
        val ecoView = get(scope, "/ecos/$ecoId")["item"]
        assertThat(ecoView["status"].asText()).isEqualTo("RELEASED")
        assertThat(ecoView["items"].map { it["to"]["state"].asText() }).containsOnly("RELEASED")

        val ecns = get(scope, "/ecns")["items"]
        assertThat(ecns).hasSize(1)
        val ecn = ecns.single()
        assertThat(ecoView["ecnId"].asText()).isEqualTo(ecn["id"].asText())
        assertThat(ecn["number"].asText()).isEqualTo("ECN-ECO-MIX-01")
        assertThat(ecn["ecoId"].asText()).isEqualTo(ecoId)
        assertThat(ecn["ecoNumber"].asText()).isEqualTo("ECO-MIX-01")
        assertThat(ecn["issuedBy"].asText()).isEqualTo(uid(scope.approver2))
        assertThat(ecn["items"]).hasSize(4)
        assertThat(ecn["items"].map { it["entityType"].asText() to it["entityId"].asText() }).containsExactlyInAnyOrder(
            "PART" to mixed.root["id"].asText(),
            "PART" to mixed.child["id"].asText(),
            "BOM" to mixed.bom["id"].asText(),
            "DOCUMENT" to mixed.doc["id"].asText(),
        )
        assertThat(ecn["items"].map { it["to"]["state"].asText() }).containsOnly("RELEASED")

        val beforeRetry = scope.version
        decide(approvalId, "approve", scope.approver2).expect(409, "INVALID_TRANSITION")
        assertThat(scope.version).isEqualTo(beforeRetry)
        assertThat(get(scope, "/ecns")["items"]).hasSize(1)
        assertThat(get(scope, "/parts/${mixed.root["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/boms/${mixed.bom["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/documents/${mixed.doc["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
    }

    @Test
    fun `ECO-MIX-02 실제 혼합 ECO 최종 승인 중 발행 실패는 상태 버전 감사 결재 ECN을 전부 롤백한다`() {
        // Keep one valid issued notice visible while the injected draft collision stays private.
        val control = createMixedEco("ECO-CONTROL", createMixed("CONTROL"))["id"].asText()
        val controlApproval = submit(control, listOf(scope.approver))["lastApprovalId"].asText()
        decide(controlApproval, "approve", scope.approver).expect(200)
        val visible = get(scope, "/ecns")["items"]
        assertThat(visible.single()["ecoId"].asText()).isEqualTo(control)

        val mixed = createMixed("MIX-02")
        val eco = createMixedEco("ECO-MIX-02", mixed)
        val ecoId = eco["id"].asText()
        val approvalId = submit(ecoId, listOf(scope.approver, scope.approver2))["lastApprovalId"].asText()
        decide(approvalId, "approve", scope.approver).expect(200)
        val revisionIds = listOfNotNull(
            mixed.root["revision"]["revisionId"].asText(),
            mixed.child["revision"]["revisionId"].asText(),
            mixed.bom["revision"]["revisionId"].asText(),
            mixed.doc["revision"]["revisionId"].asText(),
        )
        assertThat(targetStates(mixed)).containsOnly("IN_REVIEW")

        // 실제 ECN 저장의 유일 제약을 깨뜨려 릴리스 전이가 끝난 뒤 발행 단계에서 실패하게 만든다. 대역은 쓰지 않는다.
        val otherEcoId = write(
            scope, "POST", "/ecos",
            mapOf("number" to "ECO-MIX-OTHER", "title" to "충돌용 ECO", "reason" to "실패 주입"),
            scope.editor, 201,
        )["id"].asText()
        val now = Timestamp.from(Instant.now())
        jdbc.update(
            "insert into pdm_ecn (id, scope_id, eco_id, number, title, issued_by, issued_at, version, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            UUID.randomUUID().toString(), scope.id, otherEcoId, "ECN-ECO-MIX-02", "충돌 주입", uid(scope.approver2), now, 0L, now, now,
        )
        val before = snapshot(ecoId, approvalId, revisionIds)
        assertThat(before.targetStates).containsOnly(LifecycleState.IN_REVIEW)
        assertThat(before.ecnForEco).isZero()
        assertThat(before.ecnTotal).isEqualTo(2)
        assertThat(before.approvalStatus).isEqualTo(ApprovalStatus.PENDING)
        assertThat(before.approvalSeq).isEqualTo(2)
        assertThat(before.steps).containsExactly(ApprovalStepStatus.APPROVED, ApprovalStepStatus.PENDING)

        val failed = decide(approvalId, "approve", scope.approver2, comment = "실패할 최종 승인")
        assertThat(failed.status).isIn(409, 500)
        assertThat(failed.json["code"].asText()).isIn("DUPLICATE", "INTERNAL_ERROR")

        val after = snapshot(ecoId, approvalId, revisionIds)
        println("collision before=$before after=$after control=$control")
        assertThat(after).isEqualTo(before)
        assertThat(get(scope, "/ecos/$otherEcoId")["item"]["ecnId"].isNull).isTrue()
        assertThat(get(scope, "/ecos/$control")["item"]["ecnId"]).isEqualTo(visible.single()["id"])
        assertThat(after.scopeVersion).isEqualTo(before.scopeVersion)
        assertThat(after.ecoStatus).isEqualTo("IN_REVIEW")
        assertThat(after.targetStates).containsOnly(LifecycleState.IN_REVIEW)
        assertThat(after.approvalStatus).isEqualTo(ApprovalStatus.PENDING)
        assertThat(after.approvalSeq).isEqualTo(2)
        assertThat(after.steps).containsExactly(ApprovalStepStatus.APPROVED, ApprovalStepStatus.PENDING)
        assertThat(after.auditCount).isEqualTo(before.auditCount)
        assertThat(after.ecnForEco).isZero()
        assertThat(after.ecnTotal).isEqualTo(2)
        assertThat(
            jdbc.queryForObject("select count(*) from pdm_ecn where eco_id = ? and number = ?", Int::class.java, otherEcoId, "ECN-ECO-MIX-02"),
        ).isEqualTo(1)

        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecos/$ecoId")["item"]["ecnId"].isNull).isTrue()
        assertThat(targetStates(mixed)).containsOnly("IN_REVIEW")
        assertThat(get(scope, "/ecns")["items"]).hasSize(1).isEqualTo(visible)
    }

    private data class Mixed(val root: JsonNode, val child: JsonNode, val bom: JsonNode, val doc: JsonNode)

    private data class Snapshot(
        val scopeVersion: Long,
        val ecoStatus: String,
        val targetStates: List<LifecycleState>,
        val auditCount: Int,
        val ecnForEco: Long,
        val ecnTotal: Long,
        val approvalStatus: ApprovalStatus,
        val approvalSeq: Int,
        val steps: List<ApprovalStepStatus>,
    )

    private fun createMixed(tag: String): Mixed {
        val root = createPart("$tag-ROOT")
        val child = createPart("$tag-CHILD")
        val bom = write(
            scope, "POST", "/boms",
            mapOf(
                "rootPartId" to root["id"].asText(),
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "usage" to "EBOM",
            ),
            scope.editor, 201,
        )
        write(
            scope, "PUT", "/boms/${bom["id"].asText()}",
            mapOf(
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "lines" to listOf(
                    mapOf(
                        "sortNo" to 1,
                        "childPartId" to child["id"].asText(),
                        "childPartRevisionId" to child["revision"]["revisionId"].asText(),
                        "quantity" to "2",
                        "unit" to "EA",
                    ),
                ),
            ),
            scope.editor,
        )
        val doc = write(
            scope, "POST", "/documents",
            mapOf("number" to "$tag-DOC", "title" to "혼합 변경 문서"),
            scope.editor, 201,
        )
        return Mixed(root, child, get(scope, "/boms/${bom["id"].asText()}")["item"], doc)
    }

    private fun createMixedEco(number: String, mixed: Mixed): JsonNode {
        val eco = write(
            scope, "POST", "/ecos",
            mapOf("number" to number, "title" to "혼합 대상 변경", "reason" to "실제 조립 회귀"),
            scope.editor, 201,
        )
        val items = listOf(
            item("PART", mixed.root),
            item("PART", mixed.child),
            item("BOM", mixed.bom),
            item("DOCUMENT", mixed.doc),
        )
        return write(
            scope, "PUT", "/ecos/${eco["id"].asText()}",
            mapOf("title" to "혼합 대상 변경", "reason" to "실제 조립 회귀", "items" to items),
            scope.editor,
        ).let { eco }
    }

    private fun item(type: String, node: JsonNode) = mapOf(
        "entityType" to type,
        "entityId" to node["id"].asText(),
        "toRevisionId" to node["revision"]["revisionId"].asText(),
    )

    private fun createPart(number: String): JsonNode = write(
        scope, "POST", "/parts",
        mapOf("number" to number, "name" to "품목 $number", "description" to "설명", "unit" to "EA"),
        scope.editor, 201,
    )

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

    private fun targetStates(mixed: Mixed): List<String> = listOf(
        get(scope, "/parts/${mixed.root["id"].asText()}")["item"]["revision"]["state"].asText(),
        get(scope, "/parts/${mixed.child["id"].asText()}")["item"]["revision"]["state"].asText(),
        get(scope, "/boms/${mixed.bom["id"].asText()}")["item"]["revision"]["state"].asText(),
        get(scope, "/documents/${mixed.doc["id"].asText()}")["item"]["revision"]["state"].asText(),
    )

    private fun snapshot(ecoId: String, approvalId: String, revisionIds: List<String>): Snapshot {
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
                    targetStates = revisionIds.map { id ->
                        revisions.findAll(listOf(id)).getValue(id).lifecycleState
                    },
                    auditCount = audit.list(PdmRefs.scope(scope.id)).size,
                    ecnForEco = requireNotNull(jdbc.queryForObject("select count(*) from pdm_ecn where eco_id = ?", java.lang.Long::class.java, ecoId)).toLong(),
                    ecnTotal = requireNotNull(jdbc.queryForObject("select count(*) from pdm_ecn where scope_id = ?", java.lang.Long::class.java, scope.id)).toLong(),
                    approvalStatus = approval.status,
                    approvalSeq = approval.currentSeq,
                    steps = approval.steps.map { it.status },
                )
            },
        )
    }
}
