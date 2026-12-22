package studio.plm.it.core

import com.jayway.jsonpath.JsonPath
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.hamcrest.Matchers.contains
import org.hamcrest.Matchers.hasSize
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.http.MediaType
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.ResultActionsDsl
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.approval.ApprovalCommandFacade
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.SubjectType
import studio.plm.core.approval.SubmitApprovalCommand
import studio.plm.core.common.ScopeRef
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.fake.FakeProject
import studio.plm.pms.api.fake.FakeProjectAccess
import studio.plm.pms.api.fake.RecordingApprovalTargetHandler
import studio.plm.pms.api.fake.SwitchableApprovalScopeProbe
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

@CoreIntegrationTest
@TestPropertySource(properties = ["plm.demo-mode.enabled=true", "plm.demo-mode.seed=true"])
@Import(ApprovalInboxTest.Handlers::class)
class ApprovalInboxTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val engine: ApprovalEngine,
    @Autowired private val facade: ApprovalCommandFacade,
    @Autowired private val projects: FakeProjectAccess,
    @Autowired private val deliverableTargetHandler: RecordingApprovalTargetHandler,
    @Autowired private val probe: SwitchableApprovalScopeProbe,
    @Autowired private val capture: SqlCountCapture,
    @Autowired private val users: UserService,
    @Autowired transactionManager: PlatformTransactionManager,
) {
    @TestConfiguration
    class Handlers {
        @Bean
        fun deliverableTargetHandler() = RecordingApprovalTargetHandler(SubjectType("PMS", PmsRefs.DELIVERABLE))

        @Bean
        fun pdmTargetHandler() = RecordingApprovalTargetHandler(SubjectType("PDM", "ECO"))
    }

    private val tx = TransactionTemplate(transactionManager)
    private lateinit var project: FakeProject
    private lateinit var approvalId: String

    @BeforeEach
    fun setUp() {
        deliverableTargetHandler.calls.clear()
        project = projects.put(
            FakeProject(
                ownerId = actor("pm").userId,
                members = mapOf(
                    actor("pm").userId to ProjectRole.PM,
                    actor("engineer").userId to ProjectRole.MEMBER,
                    actor("qa").userId to ProjectRole.APPROVER,
                    actor("director").userId to ProjectRole.APPROVER,
                    actor("viewer").userId to ProjectRole.VIEWER,
                ),
                version = 7,
            ),
        )
        approvalId = submit(PmsRefs.scope(project.id))
    }

    @AfterEach
    fun tearDown() {
        probe.reset()
        projects.clear()
    }

    @Test
    fun `mine은 현재 차례만, sent는 내 상신을 projectVersion과 함께 보여준다`() {
        inbox("mine", "qa").andExpect {
            status { isOk() }
            jsonPath("$.items", hasSize<Any>(1))
            jsonPath("$.items[0].id") { value(approvalId) }
            jsonPath("$.items[0].projectId") { value(project.id) }
            jsonPath("$.items[0].projectVersion") { value(7) }
            jsonPath("$.items[0].subjectRef.module") { value("PMS") }
            jsonPath("$.items[0].subjectRef.entityType") { value("DELIVERABLE") }
            jsonPath("$.items[0].subjectTitle") { value("요구사항서 v1") }
            jsonPath("$.items[0].requesterId") { value(actor("engineer").userId) }
            jsonPath("$.items[0].status") { value("PENDING") }
            jsonPath("$.items[0].currentSeq") { value(1) }
            jsonPath("$.items[0].steps[*].status", contains("PENDING", "WAITING"))
        }
        inbox("mine", "director").andExpect { jsonPath("$.items", hasSize<Any>(0)) }
        inbox("sent", "engineer").andExpect { jsonPath("$.items[*].id", contains(approvalId)) }
        inbox("other", "qa").andExpect { status { isBadRequest() }; jsonPath("$.violations[0].field") { value("box") } }
    }

    @Test
    fun `프로젝트 접근을 잃거나 미등록 모듈의 결재는 결재함에서 빠진다`() {
        val hidden = submit(ScopeRef("PDM", UUID.randomUUID().toString()), module = "PDM", type = "ECO")
        inbox("sent", "engineer").andExpect { jsonPath("$.items[*].id", contains(approvalId)) }
        detail(hidden, "engineer").andExpect { status { isNotFound() } }

        projects.put(project.copy(members = project.members - actor("qa").userId))
        inbox("mine", "qa").andExpect { jsonPath("$.items", hasSize<Any>(0)) }
        detail(approvalId, "qa").andExpect { status { isForbidden() } }
    }

    @Test
    fun `상세는 참여자와 PM·ADMIN만 볼 수 있다`() {
        listOf("engineer", "qa", "director", "pm", "admin").forEach { detail(approvalId, it).andExpect { status { isOk() } } }
        listOf("viewer", "outsider").forEach {
            detail(approvalId, it).andExpect { status { isForbidden() }; jsonPath("$.code") { value("FORBIDDEN") } }
        }
        detail(UUID.randomUUID().toString(), "pm").andExpect { status { isNotFound() } }
    }

    @Test
    fun `순차 승인은 매번 새 projectVersion을 돌려주고 마지막에만 대상을 승인한다`() {
        decide("approve", "qa", "\"7\"", """{"comment":"좋습니다"}""").andExpect {
            status { isOk() }
            jsonPath("$.projectId") { value(project.id) }
            jsonPath("$.projectVersion") { value(8) }
            jsonPath("$.result.projectVersion") { value(8) }
            jsonPath("$.result.status") { value("PENDING") }
            jsonPath("$.result.currentSeq") { value(2) }
            jsonPath("$.result.steps[0].comment") { value("좋습니다") }
        }
        assertThat(callNames()).containsExactly("submitted")

        decide("approve", "director", "\"8\"", null).andExpect { status { isOk() }; jsonPath("$.result.status") { value("APPROVED") } }
        assertThat(callNames()).containsExactly("submitted", "approved")
    }

    @Test
    fun `반려는 사유가 필수이고 회수는 상신자만 가능하다`() {
        decide("reject", "qa", "\"7\"", """{"comment":"  "}""").andExpect {
            status { isBadRequest() }
            jsonPath("$.violations[0].code") { value("COMMENT_REQUIRED") }
        }
        decide("withdraw", "pm", "\"7\"", null).andExpect { status { isForbidden() } }
        assertThat(projects.get(project.id).version).isEqualTo(7)

        decide("reject", "qa", "\"7\"", """{"comment":"근거 부족"}""").andExpect {
            status { isOk() }
            jsonPath("$.result.status") { value("REJECTED") }
            jsonPath("$.result.steps[1].status") { value("CANCELLED") }
        }
        decide("withdraw", "engineer", "\"8\"", null).andExpect { status { isConflict() }; jsonPath("$.code") { value("INVALID_TRANSITION") } }
    }

    @Test
    fun `If-Match 누락·형식 오류는 400, 불일치는 409 STALE_VERSION이다`() {
        decide("approve", "qa", null, null).andExpect { status { isBadRequest() }; jsonPath("$.violations[0].code") { value("IF_MATCH_REQUIRED") } }
        decide("approve", "qa", "7", null).andExpect { status { isBadRequest() }; jsonPath("$.violations[0].code") { value("IF_MATCH_INVALID") } }
        decide("approve", "qa", "\"6\"", null).andExpect { status { isConflict() }; jsonPath("$.code") { value("STALE_VERSION") } }
        detail(approvalId, "qa").andExpect { jsonPath("$.status") { value("PENDING") } }
    }

    @Test
    fun `scope는 쓰기 밖에서 스칼라로 읽고 프로브 뒤에야 쓰기 트랜잭션이 시작된다`() {
        var probedOutsideTx = false
        var probeMark = 0L
        probe.delegate = studio.plm.core.approval.ApprovalScopeProbe { id, scope ->
            assertThat(id).isEqualTo(approvalId)
            assertThat(scope).isEqualTo(PmsRefs.scope(project.id))
            probedOutsideTx = !TransactionSynchronizationManager.isActualTransactionActive()
            probeMark = capture.mark()
        }

        // 사용자 확인은 파사드 호출 전에 끝나므로 측정 구간 밖에서 조회한다.
        val approver = actor("qa")
        val sql = capture.capture { facade.decide(approvalId, ApprovalDecision.APPROVE, null, approver, 7) }

        assertThat(probedOutsideTx).isTrue()
        val before = sql.events.filter { it.sequence <= probeMark }
        assertThat(before.mapNotNull { it.sql }).containsExactly("select scope_module, scope_id from core_approval_request where id = ?")
        assertThat(before.map { it.type.name }).doesNotContain("TX_BEGIN")
        val first = sql.firstStatementPerTransaction().single()
        assertThat(first.isForUpdate).describedAs(sql.toString()).isTrue()
        assertThat(first.touches("core_approval_request")).isTrue()
    }

    @Test
    fun `프로브 장벽 사이에 다른 쓰기가 커밋되면 기존 버전의 결정은 거부된다`() {
        val resolved = CountDownLatch(1)
        val resume = CountDownLatch(1)
        probe.delegate = studio.plm.core.approval.ApprovalScopeProbe { _, _ ->
            resolved.countDown()
            check(resume.await(10, TimeUnit.SECONDS))
        }
        var response: String? = null
        val worker = thread { response = decide("approve", "qa", "\"7\"", null).andReturn().response.contentAsString }
        assertThat(resolved.await(10, TimeUnit.SECONDS)).isTrue()
        tx.executeWithoutResult { projects.finishWrite(project.id) }
        resume.countDown()
        worker.join(10_000)

        assertThat(JsonPath.read<String>(response, "$.code")).isEqualTo("STALE_VERSION")
        detail(approvalId, "qa").andExpect { jsonPath("$.status") { value("PENDING") }; jsonPath("$.projectVersion") { value(8) } }
    }

    @Test
    fun `결정 파사드는 트랜잭션 안에서 호출할 수 없다`() {
        assertThatThrownBy {
            tx.executeWithoutResult { facade.decide(approvalId, ApprovalDecision.APPROVE, null, actor("qa"), 7) }
        }.isInstanceOf(IllegalStateException::class.java)
    }

    private fun actor(login: String): Actor = users.findActiveActor(login)!!

    private fun callNames() = deliverableTargetHandler.calls.map { it.first }

    private fun submit(scope: ScopeRef, module: String = "PMS", type: String = PmsRefs.DELIVERABLE): String = tx.execute {
        engine.submit(
            SubmitApprovalCommand(
                subject = studio.plm.core.common.ExternalArtifactRef(module, type, UUID.randomUUID().toString(), "r-1"),
                scope = scope,
                subjectTitle = "요구사항서 v1",
                approverIds = listOf(actor("qa").userId, actor("director").userId),
                requester = actor("engineer"),
            ),
        ).id
    }!!

    private fun inbox(box: String, login: String) = mvc.get("/api/v1/approvals?box=$box") { header("X-Demo-User", login) }

    private fun detail(id: String, login: String) = mvc.get("/api/v1/approvals/$id") { header("X-Demo-User", login) }

    private fun decide(action: String, login: String, ifMatch: String?, body: String?): ResultActionsDsl =
        mvc.post("/api/v1/approvals/$approvalId/$action") {
            header("X-Demo-User", login)
            ifMatch?.let { header("If-Match", it) }
            body?.let { contentType = MediaType.APPLICATION_JSON; content = it }
        }
}
