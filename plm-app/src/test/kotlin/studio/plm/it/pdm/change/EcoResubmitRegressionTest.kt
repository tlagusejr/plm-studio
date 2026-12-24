package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.mock.web.MockMultipartFile
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.app.demo.DemoSeedService
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole

/**
 * 결재 중에 같은 문서의 다른 개정이 발행되어 최종 승인이 막힌 ECO를 반려, 수정, 재상신으로 푸는 회귀 테스트.
 *
 * 역할은 데모 계정을 쓴다. engineer가 상신하고 qa와 director가 차례로 결재한다.
 */
@PdmIntegrationTest
class EcoResubmitRegressionTest : PdmFixture() {
    @Autowired lateinit var seeds: DemoSeedService
    @Autowired lateinit var revisions: RevisionService
    @Autowired lateinit var transactions: PlatformTransactionManager

    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        seeds.seedAll()
        val base = newScope()
        scope = Scope(base.id, base.manager, ENGINEER, base.editor2, QA, DIRECTOR, base.viewer, base.outsider)
        scope.version = base.version
        mapOf(ENGINEER to PdmRole.EDITOR, QA to PdmRole.APPROVER, DIRECTOR to PdmRole.APPROVER).forEach { (login, role) ->
            write(scope, "PUT", "/members/${uid(login)}", mapOf("role" to role), scope.manager)
        }
    }

    @Test
    fun `ECO-RESUBMIT-01 다른 발행으로 막힌 최종 승인은 반려와 재상신을 거쳐 ECN 발행까지 간다`() {
        val doc = write(scope, "POST", "/documents", mapOf("number" to "DOC-RESUBMIT", "title" to "재상신 문서"), scope.editor, 201)
        val docId = doc["id"].asText()
        val releasedA = doc["latestRevisionId"].asText()
        releaseFirst(docId, releasedA)

        write(scope, "POST", "/documents/$docId/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        val intervening = checkin(docId, "b1.txt")
        val target = checkin(docId, "b2.txt")
        assertThat(history(docId)).containsExactly("B.2:IN_WORK", "B.1:IN_WORK", "A.1:RELEASED")

        val ecoId = createEco("ECO-RESUBMIT")
        putEco(ecoId, docId, from = releasedA, to = target)
        val firstApproval = submit(ecoId)
        approve(firstApproval, scope.approver)
        assertThat(history(docId)).containsExactly("B.2:IN_REVIEW", "B.1:IN_WORK", "A.1:RELEASED")

        releaseDirectly(intervening)
        assertThat(history(docId)).containsExactly("B.2:IN_REVIEW", "B.1:RELEASED", "A.1:RELEASED")

        // 최종 승인은 막히고 ECO, 문서, 결재, 감사, 버전이 모두 그대로다.
        val versionBefore = scope.version
        val auditBefore = get(scope, "/audit")["items"]
        val approvalBefore = call("GET", "/approvals/$firstApproval", scope.approver2).expect(200)
        val blocked = decide(firstApproval, "approve", scope.approver2).expect(409, "RELEASE_BLOCKED")
        assertThat(blocked["violations"].map { it["code"].asText() to it["entityId"].asText() })
            .containsExactly("REVISION_NOT_LATEST" to docId)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(versionBefore)
        assertThat(get(scope, "/audit")["items"]).isEqualTo(auditBefore)
        assertThat(call("GET", "/approvals/$firstApproval", scope.approver2).expect(200)).isEqualTo(approvalBefore)
        val stillInReview = eco(ecoId)
        assertThat(stillInReview["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(stillInReview["lastApprovalId"].asText()).isEqualTo(firstApproval)
        assertThat(stillInReview["ecnId"].isNull).isTrue()
        assertThat(history(docId)).containsExactly("B.2:IN_REVIEW", "B.1:RELEASED", "A.1:RELEASED")
        assertThat(ecnsOf(ecoId)).isEmpty()

        // 반려하면 ECO는 초안으로, 문서는 작성 중으로 돌아간다.
        decideOnce(firstApproval, "reject", scope.approver2, "변경 전 개정을 고쳐 주세요")
        assertThat(eco(ecoId)["status"].asText()).isEqualTo("DRAFT")
        assertThat(history(docId)).containsExactly("B.2:IN_WORK", "B.1:RELEASED", "A.1:RELEASED")

        // 변경 전 개정을 그대로 둔 재상신은 여전히 막히고 아무것도 바꾸지 않는다.
        val versionInDraft = scope.version
        val auditInDraft = get(scope, "/audit")["items"]
        val draft = eco(ecoId)
        val refused = call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, versionInDraft, approverBody()).expect(409, "RELEASE_BLOCKED")
        assertThat(refused["violations"].map { it["code"].asText() }).containsExactly("REVISION_NOT_LATEST")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(versionInDraft)
        assertThat(eco(ecoId)).isEqualTo(draft)
        assertThat(get(scope, "/audit")["items"]).isEqualTo(auditInDraft)
        assertThat(history(docId)).containsExactly("B.2:IN_WORK", "B.1:RELEASED", "A.1:RELEASED")

        // 최근 발행본으로 고치면 재상신과 결재를 거쳐 ECN이 나온다.
        putEco(ecoId, docId, from = intervening, to = target)
        assertThat(eco(ecoId)["items"].single()["from"]["revisionId"].asText()).isEqualTo(intervening)
        val secondApproval = submit(ecoId)
        assertThat(secondApproval).isNotEqualTo(firstApproval)
        approve(secondApproval, scope.approver)
        assertThat(ecnsOf(ecoId)).isEmpty()
        approve(secondApproval, scope.approver2)

        val released = eco(ecoId)
        assertThat(released["status"].asText()).isEqualTo("RELEASED")
        assertThat(history(docId)).containsExactly("B.2:RELEASED", "B.1:RELEASED", "A.1:RELEASED")
        val ecn = ecnsOf(ecoId).single()
        assertThat(released["ecnId"].asText()).isEqualTo(ecn["id"].asText())
        assertThat(ecn["number"].asText()).isEqualTo("ECN-ECO-RESUBMIT")
        assertThat(ecn["issuedBy"].asText()).isEqualTo(uid(DIRECTOR))
        assertThat(ecn["items"].single()["from"]["revisionId"].asText()).isEqualTo(intervening)
        assertThat(ecn["items"].single()["to"]["revisionId"].asText()).isEqualTo(target)

        val audits = get(scope, "/audit")["items"]
        assertThat(audits.of(ecoId)).containsExactlyInAnyOrder(
            "PDM_ECO_CREATED:$ENGINEER",
            "PDM_ECO_PUT:$ENGINEER",
            "PDM_ECO_SUBMITTED:$ENGINEER",
            "PDM_ECO_REJECTED:$DIRECTOR",
            "PDM_ECO_PUT:$ENGINEER",
            "PDM_ECO_SUBMITTED:$ENGINEER",
            "PDM_ECO_RELEASED:$DIRECTOR",
            // 막힌 최종 승인은 결재 감사도 남기지 않는다.
            "APPROVAL_SUBMITTED:$ENGINEER",
            "APPROVAL_STEP_APPROVED:$QA",
            "APPROVAL_REJECTED:$DIRECTOR",
            "APPROVAL_SUBMITTED:$ENGINEER",
            "APPROVAL_STEP_APPROVED:$QA",
            "APPROVAL_APPROVED:$DIRECTOR",
        )
        assertThat(audits.of(ecn["id"].asText())).containsExactly("PDM_ECN_ISSUED:$DIRECTOR")
    }

    /**
     * 결재 중에 끼어든 발행을 만든다.
     *
     * 화면과 API로는 만들 수 없다. 최신 개정이 IN_REVIEW이면 새 개정을 막고, ECO는 최신 개정만 발행하기 때문이다.
     * 그래서 실제 [RevisionService]로 같은 문서의 이전 반복을 직접 발행한다. scopeVersion은 바뀌지 않는다.
     */
    private fun releaseDirectly(revisionId: String) {
        val actor = users.findActiveActor(scope.manager)!!
        TransactionTemplate(transactions).executeWithoutResult {
            revisions.transition(revisionId, LifecycleState.IN_REVIEW, PdmRefs.scope(scope.id), actor)
            revisions.transition(revisionId, LifecycleState.RELEASED, PdmRefs.scope(scope.id), actor)
        }
    }

    private fun releaseFirst(docId: String, revisionId: String) {
        val ecoId = createEco("ECO-RESUBMIT-FIRST")
        putEco(ecoId, docId, from = null, to = revisionId)
        val approvalId = submit(ecoId)
        approve(approvalId, scope.approver)
        approve(approvalId, scope.approver2)
        assertThat(history(docId)).containsExactly("A.1:RELEASED")
    }

    private fun createEco(number: String): String =
        write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "재상신 회귀"), scope.editor, 201)["id"].asText()

    private fun putEco(ecoId: String, docId: String, from: String?, to: String): JsonNode {
        val item = mapOf("entityType" to "DOCUMENT", "entityId" to docId, "fromRevisionId" to from, "toRevisionId" to to)
        return write(scope, "PUT", "/ecos/$ecoId", mapOf("title" to "재상신 회귀", "items" to listOf(item)), scope.editor)
    }

    private fun approverBody() = mapOf("approverIds" to listOf(uid(QA), uid(DIRECTOR)))

    private fun submit(ecoId: String): String {
        val submitted = write(scope, "POST", "/ecos/$ecoId/submit", approverBody(), scope.editor)
        assertThat(submitted["status"].asText()).isEqualTo("IN_REVIEW")
        return submitted["lastApprovalId"].asText()
    }

    private fun approve(approvalId: String, login: String) = decideOnce(approvalId, "approve", login)

    /** 성공한 결정은 scopeVersion을 정확히 1 올린다. */
    private fun decideOnce(approvalId: String, action: String, login: String, comment: String? = null) {
        val before = scope.version
        val decided = decide(approvalId, action, login, comment).expect(200)
        assertThat(decided["projectVersion"].asLong()).isEqualTo(before + 1)
        scope.version = before + 1
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    private fun decide(approvalId: String, action: String, login: String, comment: String? = null): PdmReply {
        val body = if (comment == null) emptyMap<String, Any>() else mapOf("comment" to comment)
        return call("POST", "/approvals/$approvalId/$action", login, scope.version, body)
    }

    /** 체크아웃한 문서에 새 파일을 올리고 그 파일이 붙은 개정 ID를 돌려준다. */
    private fun checkin(docId: String, name: String): String {
        write(scope, "POST", "/documents/$docId/checkout", null, scope.editor)
        val file = MockMultipartFile("file", name, "text/plain", name.toByteArray())
        val saved = upload("${scope.path}/documents/$docId/checkin", scope.editor, scope.version, file).expect(200)
        scope.version = saved["scopeVersion"].asLong()
        return saved["result"]["latestRevisionId"].asText()
    }

    private fun eco(id: String): JsonNode = get(scope, "/ecos/$id")["item"]

    private fun ecnsOf(ecoId: String): List<JsonNode> = get(scope, "/ecns")["items"].filter { it["ecoId"].asText() == ecoId }

    private fun history(docId: String): List<String> = get(scope, "/documents/$docId/revisions")["items"].map { row ->
        val revision = row["revision"]
        "${revision["revisionLabel"].asText()}.${revision["iteration"].asText()}:${revision["state"].asText()}"
    }

    /** 대상 하나의 감사 동작과 그것을 한 데모 계정. */
    private fun JsonNode.of(entityId: String): List<String> {
        val logins = listOf(ENGINEER, QA, DIRECTOR).associateBy { uid(it) }
        return filter { it["subjectRef"]["entityId"].asText() == entityId }
            .map { "${it["action"].asText()}:${logins[it["actorId"].asText()]}" }
    }

    private companion object {
        const val ENGINEER = "engineer"
        const val QA = "qa"
        const val DIRECTOR = "director"
    }
}
