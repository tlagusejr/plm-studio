package studio.plm.core.approval

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.transaction.IllegalTransactionStateException
import studio.plm.core.CoreJpaTest
import studio.plm.core.CoreTestData
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor

/** 콜백 순서를 기록하고 필요하면 실패하는 대상 핸들러. */
class RecordingTargetHandler(private vararg val types: String) : ApprovalTargetHandler {
    val calls = mutableListOf<String>()
    var failOn: String? = null

    override fun supports(subjectType: SubjectType) = subjectType.module == "PMS" && subjectType.entityType in types
    override fun onSubmitted(context: ApprovalTransitionContext) = call("submitted")
    override fun onApproved(context: ApprovalTransitionContext) = call("approved")
    override fun onRejected(context: ApprovalTransitionContext) = call("rejected")
    override fun onWithdrawn(context: ApprovalTransitionContext) = call("withdrawn")

    private fun call(name: String) {
        calls += name
        if (failOn == name) error("$name 실패")
    }
}

@TestConfiguration
class ApprovalTestConfiguration {
    @Bean
    fun primaryTargetHandler() = RecordingTargetHandler("DELIVERABLE", "DOUBLE")

    /** DOUBLE 유형은 두 핸들러가 지원해 중복 등록 상황을 만든다. */
    @Bean
    fun duplicateTargetHandler() = RecordingTargetHandler("DOUBLE")
}

@CoreJpaTest
@Import(ApprovalTestConfiguration::class)
class ApprovalEngineTest(
    @Autowired private val engine: ApprovalEngine,
    @Autowired private val requests: ApprovalRequestRepository,
    @Autowired private val primaryTargetHandler: RecordingTargetHandler,
    @Autowired private val data: CoreTestData,
) {
    private lateinit var requester: Actor
    private lateinit var first: Actor
    private lateinit var second: Actor
    private lateinit var scope: ScopeRef
    private lateinit var subject: ExternalArtifactRef

    @BeforeEach
    fun setUp() {
        requester = data.newActor("requester")
        first = data.newActor("first")
        second = data.newActor("second")
        scope = data.newScope()
        subject = data.newOwner()
        primaryTargetHandler.calls.clear()
        primaryTargetHandler.failOn = null
    }

    @Test
    fun `다단계 승인은 순서대로 진행하고 마지막에만 대상을 승인한다`() {
        val submitted = submit()
        assertThat(submitted.steps.map { it.status }).containsExactly(ApprovalStepStatus.PENDING, ApprovalStepStatus.WAITING)

        val middle = decide(submitted.id, ApprovalDecision.APPROVE, first)
        assertThat(middle.status).isEqualTo(ApprovalStatus.PENDING)
        assertThat(middle.currentSeq).isEqualTo(2)
        assertThat(primaryTargetHandler.calls).containsExactly("submitted")

        val done = decide(submitted.id, ApprovalDecision.APPROVE, second, "확인")
        assertThat(done.status).isEqualTo(ApprovalStatus.APPROVED)
        assertThat(done.steps.map { it.status }).containsOnly(ApprovalStepStatus.APPROVED)
        assertThat(done.steps.last().comment).isEqualTo("확인")
        assertThat(primaryTargetHandler.calls).containsExactly("submitted", "approved")
        assertThat(auditActions()).containsExactlyInAnyOrder("APPROVAL_SUBMITTED", "APPROVAL_STEP_APPROVED", "APPROVAL_APPROVED")
    }

    @Test
    fun `반려는 사유가 필수이고 남은 단계를 취소하며 재상신은 새 요청이다`() {
        val submitted = submit()
        assertThatThrownBy { decide(submitted.id, ApprovalDecision.REJECT, first, "  ") }
            .isInstanceOfSatisfying(PlmException::class.java) {
                assertThat(it.violations.single().code).isEqualTo(ViolationCode.COMMENT_REQUIRED)
            }

        val rejected = decide(submitted.id, ApprovalDecision.REJECT, first, "근거 부족")
        assertThat(rejected.status).isEqualTo(ApprovalStatus.REJECTED)
        assertThat(rejected.steps.map { it.status }).containsExactly(ApprovalStepStatus.REJECTED, ApprovalStepStatus.CANCELLED)
        assertThat(primaryTargetHandler.calls).containsExactly("submitted", "rejected")

        val again = submit()
        assertThat(again.id).isNotEqualTo(submitted.id)
        assertThat(requests.findById(submitted.id).get().status).isEqualTo(ApprovalStatus.REJECTED)
    }

    @Test
    fun `회수는 상신자만 할 수 있고 미처리 단계를 취소한다`() {
        val submitted = submit()
        assertThatThrownBy { decide(submitted.id, ApprovalDecision.WITHDRAW, first) }.hasCode(ErrorCode.FORBIDDEN)

        val withdrawn = decide(submitted.id, ApprovalDecision.WITHDRAW, requester)

        assertThat(withdrawn.status).isEqualTo(ApprovalStatus.WITHDRAWN)
        assertThat(withdrawn.steps.map { it.status }).containsOnly(ApprovalStepStatus.CANCELLED)
        assertThat(primaryTargetHandler.calls).containsExactly("submitted", "withdrawn")
        assertThatThrownBy { decide(submitted.id, ApprovalDecision.WITHDRAW, requester) }.hasCode(ErrorCode.INVALID_TRANSITION)
    }

    @Test
    fun `자기결재·중복·비활성 결재자와 인원 범위를 거부한다`() {
        assertApproverViolation(ViolationCode.SELF_APPROVAL, listOf(first.userId, requester.userId))
        assertApproverViolation(ViolationCode.DUPLICATE_APPROVER, listOf(first.userId, first.userId))
        assertApproverViolation(ViolationCode.APPROVER_NOT_ELIGIBLE, listOf("unknown-user"))
        assertApproverViolation(ViolationCode.OUT_OF_RANGE, emptyList())
        assertThat(requests.existsByPendingKey(ApprovalRequest.pendingKeyOf(subject))).isFalse()
        assertThat(primaryTargetHandler.calls).isEmpty()
    }

    @Test
    fun `순번이 아니거나 결재자가 아니면 403이고 끝난 결재는 409다`() {
        val submitted = submit()
        assertThatThrownBy { decide(submitted.id, ApprovalDecision.APPROVE, second) }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy { decide(submitted.id, ApprovalDecision.APPROVE, data.newActor()) }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy { decide(submitted.id, ApprovalDecision.APPROVE, requester) }.hasCode(ErrorCode.FORBIDDEN)

        decide(submitted.id, ApprovalDecision.REJECT, first, "사유")
        assertThatThrownBy { decide(submitted.id, ApprovalDecision.APPROVE, first) }.hasCode(ErrorCode.INVALID_TRANSITION)
    }

    @Test
    fun `동일 대상의 대기 결재는 한 건이다`() {
        submit()
        assertThatThrownBy { submit() }.hasCode(ErrorCode.APPROVAL_PENDING)
        assertThat(data.count("core_approval_request", "subject_id = ?", subject.entityId)).isEqualTo(1)
    }

    @Test
    fun `핸들러가 0개이거나 중복이면 아무것도 남기지 않고 중단한다`() {
        listOf("UNKNOWN", "DOUBLE").forEach { type ->
            val target = data.newOwner(type)
            assertThatThrownBy { submit(target) }.isInstanceOf(IllegalStateException::class.java).hasMessageContaining("정확히 1개")
            assertThat(data.count("core_approval_request", "subject_id = ?", target.entityId)).isZero()
        }
        assertThat(primaryTargetHandler.calls).isEmpty()
        assertThat(auditActions()).isEmpty()
    }

    @Test
    fun `대상 콜백이 실패하면 결재 단계와 감사가 함께 롤백된다`() {
        val submitted = submit(approvers = listOf(first.userId))
        primaryTargetHandler.failOn = "approved"

        assertThatThrownBy { decide(submitted.id, ApprovalDecision.APPROVE, first) }.hasMessage("approved 실패")

        assertThat(requests.findById(submitted.id).get().status).isEqualTo(ApprovalStatus.PENDING)
        assertThat(data.count("core_approval_step", "request_id = ? and status = 'PENDING'", submitted.id)).isEqualTo(1)
        assertThat(auditActions()).containsExactly("APPROVAL_SUBMITTED")
    }

    @Test
    fun `선조회한 scope가 실제 요청과 다르면 404다`() {
        val submitted = submit()
        assertThatThrownBy {
            data.inTx { engine.decide(submitted.id, data.newScope(), ApprovalDecision.APPROVE, first, null) }
        }.hasCode(ErrorCode.NOT_FOUND)
    }

    @Test
    fun `업무 트랜잭션 없이 엔진을 호출할 수 없다`() {
        assertThatThrownBy { engine.submit(SubmitApprovalCommand(subject, scope, "제목", listOf(first.userId), requester)) }
            .isInstanceOf(IllegalTransactionStateException::class.java)
    }

    private fun submit(target: ExternalArtifactRef = subject, approvers: List<String> = listOf(first.userId, second.userId)) =
        data.inTx { engine.submit(SubmitApprovalCommand(target, scope, "요구사항서 v1", approvers, requester)) }

    private fun decide(id: String, decision: ApprovalDecision, actor: Actor, comment: String? = null) =
        data.inTx { engine.decide(id, scope, decision, actor, comment) }

    private fun auditActions(): List<String> = data.auditActions(scope)

    private fun assertApproverViolation(code: ViolationCode, approvers: List<String>) {
        assertThatThrownBy { submit(approvers = approvers) }.isInstanceOfSatisfying(PlmException::class.java) { e ->
            assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(e.violations.map { it.code }).contains(code)
            assertThat(e.violations.map { it.field }).containsOnly("approverIds")
        }
    }

    private fun org.assertj.core.api.AbstractThrowableAssert<*, *>.hasCode(code: ErrorCode) =
        isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
}
