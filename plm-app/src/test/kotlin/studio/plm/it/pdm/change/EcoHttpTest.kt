package studio.plm.it.pdm.change

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.mock.web.MockMultipartFile
import studio.plm.app.demo.DemoSeedService
import studio.plm.core.testkit.SqlCaptureResult
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** 실제 조립에서 문서 대상 ECO 상신·결재·릴리스·ECN HTTP 계약을 확인한다. */
@PdmIntegrationTest
class EcoHttpTest : PdmFixture() {
    @Autowired
    lateinit var seeds: DemoSeedService

    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `ECO-01 상신하면 대상이 IN_REVIEW로 동결되고 편집과 재상신을 거부한다`() {
        val doc = createDocument(scope, "DOC-01")
        val eco = createEco(scope, "ECO-01")
        putEco(scope, eco["id"].asText(), listOf(documentItem(scope, doc)))
        val submitted = submit(scope, eco["id"].asText(), listOf(scope.approver, scope.approver2))
        assertThat(submitted["status"].asText()).isEqualTo("IN_REVIEW")
        val approvalId = submitted["lastApprovalId"].asText()
        assertThat(approvalId).isNotBlank()
        assertThat(submitted["items"][0]["to"]["state"].asText()).isEqualTo("IN_REVIEW")

        val version = scope.version
        val docId = doc["id"].asText()
        val ecoId = eco["id"].asText()
        call("PUT", "${scope.path}/documents/$docId", scope.editor, version, mapOf("title" to "바뀜")).expect(409, "INVALID_TRANSITION")
        call("POST", "${scope.path}/documents/$docId/checkout", scope.editor, version).expect(409, "INVALID_TRANSITION")
        call("PUT", "${scope.path}/ecos/$ecoId", scope.editor, version, mapOf("title" to "바뀜", "items" to listOf(documentItem(scope, doc)))).expect(409, "INVALID_TRANSITION")
        call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, version, mapOf("approverIds" to listOf(scope.approver))).expect(409, "INVALID_TRANSITION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")

        val inbox = call("GET", "/approvals?box=mine", scope.approver).expect(200)
        val mine = inbox["items"].single { it["subjectRef"]["entityId"].asText() == ecoId }
        assertThat(mine["id"].asText()).isEqualTo(approvalId)
        assertThat(mine["subjectRef"]["module"].asText()).isEqualTo("PDM")
        assertThat(mine["subjectRef"]["entityType"].asText()).isEqualTo("ECO")
        assertThat(mine["projectId"].asText()).isEqualTo(scope.id)
        assertThat(mine["projectVersion"].asLong()).isEqualTo(version)
    }

    @Test
    fun `ECO-02 반려와 회수는 DRAFT와 IN_WORK로 돌리고 다시 편집 상신한다`() {
        val doc = createDocument(scope, "DOC-02")
        val docId = doc["id"].asText()
        val eco = createEco(scope, "ECO-02")
        val ecoId = eco["id"].asText()
        val item = documentItem(scope, doc)
        putEco(scope, ecoId, listOf(item))
        val firstApproval = submit(scope, ecoId, listOf(scope.approver))["lastApprovalId"].asText()

        val before = scope.version
        val blankReject = decide(scope, firstApproval, "reject", scope.approver)
        blankReject.expect(400, "INVALID_INPUT")
        assertThat(blankReject.json["violations"].map { it["code"].asText() }).contains("COMMENT_REQUIRED")
        assertThat(scope.version).isEqualTo(before)

        val rejected = decide(scope, firstApproval, "reject", scope.approver, comment = "근거 부족")
        rejected.expect(200)
        assertThat(rejected.json["result"]["status"].asText()).isEqualTo("REJECTED")
        val draft = get(scope, "/ecos/$ecoId")["item"]
        assertThat(draft["status"].asText()).isEqualTo("DRAFT")
        assertThat(draft["lastApprovalId"].asText()).isEqualTo(firstApproval)
        assertThat(draft["ecnId"].isNull).isTrue()
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("IN_WORK")
        write(scope, "PUT", "/documents/$docId", mapOf("title" to "반려 후 제목"))
        putEco(scope, ecoId, listOf(item), title = "반려 후 ECO")

        val second = submit(scope, ecoId, listOf(scope.approver))
        val secondApproval = second["lastApprovalId"].asText()
        assertThat(secondApproval).isNotEqualTo(firstApproval)
        val beforeWithdraw = scope.version
        decide(scope, secondApproval, "withdraw", scope.manager).expect(403, "FORBIDDEN")
        assertThat(scope.version).isEqualTo(beforeWithdraw)
        decide(scope, secondApproval, "withdraw", scope.editor).expect(200)
        val withdrawn = get(scope, "/ecos/$ecoId")["item"]
        assertThat(withdrawn["status"].asText()).isEqualTo("DRAFT")
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("IN_WORK")
        write(scope, "PUT", "/documents/$docId", mapOf("title" to "회수 후 제목"))
        putEco(scope, ecoId, listOf(item), title = "회수 후 ECO")
        val third = submit(scope, ecoId, listOf(scope.approver))
        assertThat(third["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("IN_REVIEW")
    }

    @Test
    fun `ECO-03 중간 승인은 릴리스하지 않는다`() {
        val doc = createDocument(scope, "DOC-03")
        val ecoId = createEco(scope, "ECO-03")["id"].asText()
        putEco(scope, ecoId, listOf(documentItem(scope, doc)))
        val approvalId = submit(scope, ecoId, listOf(scope.approver, scope.approver2))["lastApprovalId"].asText()

        val first = decide(scope, approvalId, "approve", scope.approver).expect(200)
        assertThat(first["result"]["status"].asText()).isEqualTo("PENDING")
        assertThat(first["result"]["currentSeq"].asInt()).isEqualTo(2)
        assertThat(first["result"]["steps"][0]["status"].asText()).isEqualTo("APPROVED")
        assertThat(first["result"]["steps"][1]["status"].asText()).isEqualTo("PENDING")
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/documents/${doc["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecns")["items"]).isEmpty()
    }

    @Test
    fun `ECO-04 최종 승인은 전체를 릴리스하고 ECN을 한 건만 발행한다`() {
        val doc = createDocument(scope, "DOC-ECN-1")
        val docId = doc["id"].asText()
        ensureCheckedIn(docId, "spec.txt", "spec-content".toByteArray())
        val revisionId = get(scope, "/documents/$docId")["item"]["latestRevisionId"].asText()
        val eco = createEco(scope, "ECO-04")
        val ecoId = eco["id"].asText()
        putEco(scope, ecoId, listOf(mapOf("entityType" to "DOCUMENT", "entityId" to docId, "toRevisionId" to revisionId)))
        val approvalId = submit(scope, ecoId, listOf(scope.approver, scope.approver2))["lastApprovalId"].asText()
        decide(scope, approvalId, "approve", scope.approver).expect(200)
        val finalDecision = decide(scope, approvalId, "approve", scope.approver2, comment = "최종 승인").expect(200)
        assertThat(finalDecision["result"]["status"].asText()).isEqualTo("APPROVED")

        val ecoView = get(scope, "/ecos/$ecoId")["item"]
        assertThat(ecoView["status"].asText()).isEqualTo("RELEASED")
        val ecnId = ecoView["ecnId"].asText()
        assertThat(ecnId).isNotBlank()
        assertThat(ecoView["items"][0]["to"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/documents/$docId/revisions")["items"][0]["revision"]["state"].asText()).isEqualTo("RELEASED")

        val ecns = get(scope, "/ecns")["items"]
        assertThat(ecns).hasSize(1)
        val ecn = ecns.single()
        assertThat(ecn["id"].asText()).isEqualTo(ecnId)
        assertThat(ecn["number"].asText()).isEqualTo("ECN-ECO-04")
        assertThat(ecn["ecoId"].asText()).isEqualTo(ecoId)
        assertThat(ecn["ecoNumber"].asText()).isEqualTo("ECO-04")
        assertThat(ecn["title"].asText()).isEqualTo("설계 변경")
        assertThat(ecn["issuedBy"].asText()).isEqualTo(uid(scope.approver2))
        assertThat(ecn["issuedAt"].asText()).isNotBlank()
        assertThat(ecn["items"]).hasSize(1)
        assertThat(ecn["items"][0]["number"].asText()).isEqualTo("DOC-ECN-1")
        assertThat(ecn["items"][0]["name"].asText()).isEqualTo("설계 사양서")
        assertThat(ecn["items"][0]["to"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/ecns/$ecnId")["item"]).isEqualTo(ecn)

        val beforeRetry = scope.version
        val retry = decide(scope, approvalId, "approve", scope.approver2)
        retry.expect(409, "INVALID_TRANSITION")
        assertThat(scope.version).isEqualTo(beforeRetry)
        assertThat(get(scope, "/ecns")["items"]).hasSize(1)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["ecnId"].asText()).isEqualTo(ecnId)

        val other = newScope()
        assertThat(get(other, "/ecns")["items"]).isEmpty()
        call("GET", "${other.path}/ecns/$ecnId", other.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/ecns/$ecnId", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "${scope.path}/ecns/$ecnId", null).expect(401, "UNAUTHENTICATED")
    }

    @Test
    fun `ECO-06 동시 최종 승인은 한 건만 성공하고 ECN은 하나다`() {
        val doc = createDocument(scope, "DOC-06")
        val ecoId = createEco(scope, "ECO-06")["id"].asText()
        putEco(scope, ecoId, listOf(documentItem(scope, doc)))
        val approvalId = submit(scope, ecoId, listOf(scope.approver, scope.approver2))["lastApprovalId"].asText()
        decide(scope, approvalId, "approve", scope.approver).expect(200)

        val expected = scope.version
        val responses = race(
            { call("POST", "/approvals/$approvalId/approve", scope.approver2, expected, mapOf("comment" to "최종")) },
            { call("POST", "/approvals/$approvalId/approve", scope.approver2, expected, mapOf("comment" to "최종")) },
        )
        assertThat(responses.map { it.status }).containsExactlyInAnyOrder(200, 409)
        val succeeded = responses.single { it.status == 200 }
        val failed = responses.single { it.status == 409 }
        assertThat(failed.json["code"].asText()).isIn("STALE_VERSION", "INVALID_TRANSITION")
        scope.version = succeeded.json["projectVersion"].asLong()
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/documents/${doc["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/ecns")["items"]).hasSize(1)
        decide(scope, approvalId, "approve", scope.approver2).expect(409, "INVALID_TRANSITION")
        assertThat(get(scope, "/ecns")["items"]).hasSize(1)
    }

    @Test
    fun `ECO-07 자기결재와 부적격 결재자 권한 없는 결정을 막는다`() {
        val doc = createDocument(scope, "DOC-07")
        val ecoId = createEco(scope, "ECO-07")["id"].asText()
        val item = listOf(documentItem(scope, doc))
        putEco(scope, ecoId, item)
        val version = scope.version

        val self = call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, version, mapOf("approverIds" to listOf(uid(scope.editor)))).expect(400, "INVALID_INPUT")
        assertThat(self["violations"].map { it["code"].asText() }).contains("SELF_APPROVAL")
        val ineligible = call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, version, mapOf("approverIds" to listOf(uid(scope.viewer)))).expect(400, "INVALID_INPUT")
        assertThat(ineligible["violations"].map { it["code"].asText() }).contains("APPROVER_NOT_ELIGIBLE")
        assertThat(scope.version).isEqualTo(version)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("DRAFT")
        assertThat(get(scope, "/documents/${doc["id"].asText()}")["item"]["revision"]["state"].asText()).isEqualTo("IN_WORK")

        val approvalId = submit(scope, ecoId, listOf(scope.approver, scope.approver2))["lastApprovalId"].asText()
        listOf(scope.version - 1, scope.version).forEach { candidate ->
            decide(scope, approvalId, "approve", scope.approver2, version = candidate).expect(403, "FORBIDDEN")
            decide(scope, approvalId, "reject", scope.approver2, version = candidate, comment = "사유").expect(403, "FORBIDDEN")
            decide(scope, approvalId, "approve", scope.viewer, version = candidate).expect(403, "FORBIDDEN")
        }
        decide(scope, approvalId, "withdraw", scope.manager).expect(403, "FORBIDDEN")
        assertThat(scope.version).isEqualTo(version + 1)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        decide(scope, approvalId, "approve", scope.approver, version = scope.version - 1).expect(409, "STALE_VERSION")
        val intermediate = decide(scope, approvalId, "approve", scope.approver).expect(200)
        assertThat(intermediate["result"]["currentSeq"].asInt()).isEqualTo(2)
    }

    @Test
    fun `ECO-08 실제 조립에서 범위 ECO 대상 마스터 개정 결재 순으로 잠근다`() {
        val doc = createDocument(scope, "DOC-08")
        val docId = doc["id"].asText()
        val ecoId = createEco(scope, "ECO-08")["id"].asText()
        putEco(scope, ecoId, listOf(documentItem(scope, doc)))

        lateinit var submitted: PdmReply
        val submitSql = sql.capture {
            submitted = call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, scope.version, mapOf("approverIds" to listOf(uid(scope.approver))))
        }
        submitted.expect(200)
        scope.version = submitted.json["scopeVersion"].asLong()
        val approvalId = submitted.json["result"]["lastApprovalId"].asText()
        assertLockOrder(submitSql, listOf("pdm_scope", "pdm_eco", "pdm_document", "core_revision"))
        val writeTx = submitSql.transactions().single { statements -> statements.any { it.isForUpdate && it.touches("pdm_scope") } }
        assertThat(writeTx.first().let { it.isForUpdate && it.touches("pdm_scope") }).isTrue()

        val decideSql = sql.capture {
            decide(scope, approvalId, "approve", scope.approver).expect(200)
        }
        assertLockOrder(
            decideSql,
            listOf("pdm_scope", "pdm_eco", "pdm_document", "core_revision", "core_approval_request", "core_approval_step"),
        )
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/ecns")["items"]).hasSize(1)
    }

    @Test
    fun `범위 소유자와 검증 오류는 403 404 409 400으로 매핑된다`() {
        val doc = createDocument(scope, "DOC-OWN")
        val eco = createEco(scope, "ECO-OWN")
        val ecoId = eco["id"].asText()
        val item = listOf(documentItem(scope, doc))
        putEco(scope, ecoId, item)

        call("PUT", "${scope.path}/ecos/$ecoId", scope.manager, scope.version, mapOf("title" to "매니저", "items" to item)).expect(403, "FORBIDDEN")
        call("PUT", "${scope.path}/ecos/$ecoId", scope.editor2, scope.version, mapOf("title" to "타인", "items" to item)).expect(403, "FORBIDDEN")
        call("POST", "${scope.path}/ecos/$ecoId/submit", scope.manager, scope.version, mapOf("approverIds" to listOf(scope.approver))).expect(403, "FORBIDDEN")
        call("POST", "${scope.path}/ecos", scope.editor, scope.version, mapOf("number" to " eco-own ", "title" to "중복")).expect(409, "DUPLICATE")
        call("POST", "${scope.path}/ecos", scope.editor, scope.version, mapOf("number" to "E".repeat(61), "title" to "긴 번호")).expect(400, "INVALID_INPUT")
        call("POST", "${scope.path}/ecos", scope.editor, scope.version, mapOf("number" to "ECO-BLANK", "title" to "  ")).expect(400, "INVALID_INPUT")
        call("PUT", "${scope.path}/ecos/$ecoId", scope.editor, scope.version, mapOf("title" to "유형", "items" to listOf(mapOf("entityType" to "PARTX", "entityId" to "x", "toRevisionId" to "r")))).expect(400, "INVALID_INPUT")
        call("PUT", "${scope.path}/ecos/$ecoId", scope.editor, scope.version, mapOf("title" to "중복 대상", "items" to listOf(item[0], item[0]))).expect(400, "INVALID_INPUT")
        val beforeMissing = get(scope, "/ecos/$ecoId")
        val auditsBeforeMissing = get(scope, "/audit")["items"].size()
        val missingRevision =
            call("PUT", "${scope.path}/ecos/$ecoId", scope.editor, scope.version, mapOf("title" to "없는 개정", "items" to listOf(mapOf("entityType" to "DOCUMENT", "entityId" to doc["id"].asText(), "toRevisionId" to "missing")))).expect(404, "NOT_FOUND")
        assertThat(missingRevision["violations"]).isEmpty()
        assertThat(get(scope, "/ecos/$ecoId")).isEqualTo(beforeMissing)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(auditsBeforeMissing)
        val other = newScope()
        val foreignEcoId = createEco(other, "ECO-FOREIGN")["id"].asText()
        call(
            "PUT", "${other.path}/ecos/$foreignEcoId", other.editor, other.version,
            mapOf(
                "title" to "교차",
                "items" to listOf(mapOf("entityType" to "DOCUMENT", "entityId" to doc["id"].asText(), "toRevisionId" to doc["latestRevisionId"].asText())),
            ),
        ).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/ecos/$ecoId", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "${scope.path}/ecos/missing", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${other.path}/ecos/$ecoId", other.viewer).expect(404, "NOT_FOUND")

        putEco(scope, ecoId, emptyList(), title = "빈 대상")
        val blockedVersion = scope.version
        val blocked = call(
            "POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, blockedVersion,
            mapOf("approverIds" to listOf(uid(scope.approver))),
        ).expect(409, "RELEASE_BLOCKED")
        assertThat(blocked["violations"].map { it["code"].asText() }).contains("REQUIRED")
        assertThat(scope.version).isEqualTo(blockedVersion)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("DRAFT")
    }

    @Test
    fun `발행된 문서는 새 개정을 만든 뒤 체크인으로 반복을 시작한다`() {
        val doc = createDocument(scope, "DOC-NEW-REV")
        val docId = doc["id"].asText()
        val ecoId = createEco(scope, "ECO-NEW-REV")["id"].asText()
        putEco(scope, ecoId, listOf(documentItem(scope, doc)))
        val approvalId = submit(scope, ecoId, listOf(scope.approver))["lastApprovalId"].asText()
        decide(scope, approvalId, "approve", scope.approver).expect(200)
        assertThat(get(scope, "/documents/$docId")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")

        call("POST", "${scope.path}/documents/$docId/revisions", scope.editor, scope.version, mapOf("change" to "NEW_ITERATION")).expect(400, "INVALID_INPUT")
        call("POST", "${scope.path}/documents/$docId/revisions", scope.viewer, scope.version, mapOf("change" to "NEW_REVISION")).expect(403, "FORBIDDEN")
        call("POST", "${scope.path}/documents/$docId/revisions", scope.manager, scope.version, mapOf("change" to "NEW_REVISION")).expect(403, "FORBIDDEN")
        call("POST", "${scope.path}/documents/$docId/revisions", scope.editor2, scope.version, mapOf("change" to "NEW_REVISION")).expect(403, "FORBIDDEN")
        val before = scope.version
        val created = write(scope, "POST", "/documents/$docId/revisions", mapOf("change" to "NEW_REVISION", "note" to "새 개정"), scope.editor, 201)
        assertThat(created["revision"]["revisionLabel"].asText()).isEqualTo("B")
        assertThat(created["revision"]["iteration"].asInt()).isEqualTo(1)
        assertThat(created["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(created["file"].isNull).isTrue()
        assertThat(scope.version).isEqualTo(before + 1)
        call("POST", "${scope.path}/documents/$docId/revisions", scope.editor, scope.version, mapOf("change" to "NEW_REVISION")).expect(409, "INVALID_TRANSITION")

        write(scope, "POST", "/documents/$docId/checkout", null, scope.editor2)
        call("PUT", "${scope.path}/documents/$docId", scope.editor2, scope.version, mapOf("title" to "타인 수정")).expect(403, "FORBIDDEN")
        val uploaded = upload(
            scope.path + "/documents/$docId/checkin", scope.editor2, scope.version,
            MockMultipartFile("file", "b.txt", "text/plain", "b-content".toByteArray()),
        ).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
        assertThat(uploaded["result"]["revision"]["revisionLabel"].asText()).isEqualTo("B")
        assertThat(uploaded["result"]["revision"]["iteration"].asInt()).isEqualTo(1)
        assertThat(uploaded["result"]["file"]["fileName"].asText()).isEqualTo("b.txt")
        assertThat(uploaded["result"]["checkout"].isNull).isTrue()
        val history = get(scope, "/documents/$docId/revisions")["items"]
        assertThat(history.map { "${it["revision"]["revisionLabel"].asText()}.${it["revision"]["iteration"].asText()}" })
            .containsExactly("B.1", "A.1")
        assertThat(history[1]["file"].isNull).isTrue()
    }

    @Test
    fun `발행된 ECO와 ECN의 문서 제목은 다음 개정에서 제목을 바꿔도 그대로다`() {
        val doc = createDocument(scope, "DOC-RENAME")
        val docId = doc["id"].asText()
        val ecoId = createEco(scope, "ECO-RENAME")["id"].asText()
        putEco(scope, ecoId, listOf(documentItem(scope, doc)))
        val approvalId = submit(scope, ecoId, listOf(scope.approver))["lastApprovalId"].asText()
        decide(scope, approvalId, "approve", scope.approver).expect(200)
        val ecnPath = "/ecns/" + get(scope, "/ecos/$ecoId")["item"]["ecnId"].asText()
        val issued = get(scope, ecnPath)["item"]
        assertThat(issued["items"].single()["name"].asText()).isEqualTo("설계 사양서")

        write(scope, "POST", "/documents/$docId/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        write(scope, "PUT", "/documents/$docId", mapOf("title" to "바뀐 제목"))

        assertThat(get(scope, "/documents/$docId")["item"]["title"].asText()).isEqualTo("바뀐 제목")
        assertThat(get(scope, ecnPath)["item"]).isEqualTo(issued)
        assertThat(get(scope, "/ecns")["items"].single()).isEqualTo(issued)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["items"]).isEqualTo(issued["items"])

        // 다음 ECO는 바뀐 제목을 쓰고, 변경 전 개정을 빠뜨리면 상신할 수 없다.
        val nextId = createEco(scope, "ECO-RENAME-2")["id"].asText()
        val draft = putEco(scope, nextId, listOf(documentItem(scope, doc)))
        assertThat(draft["items"].single()["name"].asText()).isEqualTo("바뀐 제목")
        val submitBody = mapOf("approverIds" to listOf(uid(scope.approver)))
        val blocked = call("POST", "${scope.path}/ecos/$nextId/submit", scope.editor, scope.version, submitBody).expect(409, "RELEASE_BLOCKED")
        assertThat(blocked["violations"].map { it["code"].asText() to it["entityId"].asText() }).containsExactly("REQUIRED" to docId)
        val previous = issued["items"].single()["to"]["revisionId"].asText()
        putEco(scope, nextId, listOf(documentItem(scope, doc) + ("fromRevisionId" to previous)))
        submit(scope, nextId, listOf(scope.approver))
    }

    @Test
    fun `데모 시드는 문서와 ECO를 한 번만 만들고 다음 시드에서 덮어쓰지 않는다`() {
        seeds.seedAll()
        val scopes = call("GET", "/pdm/scopes", "engineer").expect(200)["items"]
        val demo = scopes.single { it["code"].asText() == "PDM-001" }
        val demoId = demo["id"].asText()
        val version = demo["scopeVersion"].asLong()
        assertThat(call("GET", "/pdm/scopes/$demoId/documents", "engineer").expect(200)["items"].filter { it["number"].asText() == "DOC-001" }).hasSize(1)
        assertThat(call("GET", "/pdm/scopes/$demoId/ecos", "engineer").expect(200)["items"].filter { it["number"].asText() == "ECO-001" }).hasSize(1)
        seeds.seedAll()
        assertThat(call("GET", "/pdm/scopes/$demoId", "engineer").expect(200)["scopeVersion"].asLong()).isEqualTo(version)
        assertThat(call("GET", "/pdm/scopes/$demoId/documents", "engineer").expect(200)["items"].filter { it["number"].asText() == "DOC-001" }).hasSize(1)
        assertThat(call("GET", "/pdm/scopes/$demoId/ecos", "engineer").expect(200)["items"].filter { it["number"].asText() == "ECO-001" }).hasSize(1)
    }

    private fun createDocument(target: Scope, number: String): com.fasterxml.jackson.databind.JsonNode =
        write(target, "POST", "/documents", mapOf("number" to number, "title" to "설계 사양서"), target.editor, 201)

    private fun createEco(target: Scope, number: String): com.fasterxml.jackson.databind.JsonNode =
        write(target, "POST", "/ecos", mapOf("number" to number, "title" to "설계 변경", "reason" to "사유"), target.editor, 201)

    private fun documentItem(target: Scope, doc: com.fasterxml.jackson.databind.JsonNode): Map<String, Any?> =
        mapOf(
            "entityType" to "DOCUMENT",
            "entityId" to doc["id"].asText(),
            "toRevisionId" to get(target, "/documents/${doc["id"].asText()}")["item"]["latestRevisionId"].asText(),
        )

    private fun putEco(target: Scope, ecoId: String, items: List<Map<String, Any?>>, title: String = "설계 변경"): com.fasterxml.jackson.databind.JsonNode =
        write(target, "PUT", "/ecos/$ecoId", mapOf("title" to title, "reason" to "사유", "items" to items), target.editor)

    private fun submit(target: Scope, ecoId: String, approverLogins: List<String>): com.fasterxml.jackson.databind.JsonNode =
        write(target, "POST", "/ecos/$ecoId/submit", mapOf("approverIds" to approverLogins.map { uid(it) }), target.editor)

    private fun decide(target: Scope, approvalId: String, action: String, login: String, version: Long = target.version, comment: String? = null): PdmReply {
        val body = if (comment == null) emptyMap<String, Any>() else mapOf("comment" to comment)
        val reply = call("POST", "/approvals/$approvalId/$action", login, version, body)
        if (reply.status == 200) target.version = reply.json["projectVersion"].asLong()
        return reply
    }

    private fun ensureCheckedIn(documentId: String, name: String, bytes: ByteArray) {
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val uploaded = upload(
            scope.path + "/documents/$documentId/checkin", scope.editor, scope.version,
            MockMultipartFile("file", name, "text/plain", bytes),
        ).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
    }

    private fun assertLockOrder(sql: SqlCaptureResult, expected: List<String>) {
        val tables = listOf("pdm_scope", "pdm_eco", "pdm_document", "core_revision", "core_approval_request", "core_approval_step")
        val locked = sql.statements.filter { it.isForUpdate }.map { statement -> tables.single { statement.touches(it) } }
        assertThat(locked).describedAs(sql.toString()).isEqualTo(expected)
    }
}
