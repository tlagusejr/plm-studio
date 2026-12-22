package studio.plm.core.gate

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.core.annotation.Order
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.transaction.IllegalTransactionStateException
import org.springframework.transaction.event.TransactionPhase
import org.springframework.transaction.event.TransactionalEventListener
import studio.plm.core.CoreJpaTest
import studio.plm.core.CoreTestData
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionTestConfiguration
import java.util.concurrent.CopyOnWriteArrayList

/** 향후 PDM 참여자처럼 기본 참여자보다 먼저 실행되는 테스트 참여자. */
class ExtraParticipant : GatePassParticipant {
    var extra: List<ExternalArtifactRef> = emptyList()
    var failure: RuntimeException? = null

    override fun participate(context: GatePassContext): GatePassContext {
        failure?.let { throw it }
        return if (extra.isEmpty()) context else context.withAdditionalRevisionRefs(extra)
    }
}

class GatePassedRecorder {
    val committed = CopyOnWriteArrayList<GatePassedEvent>()

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    fun on(event: GatePassedEvent) {
        committed += event
    }
}

@TestConfiguration
class GateTestConfiguration {
    @Bean
    @Order(10)
    fun extraParticipant() = ExtraParticipant()

    @Bean
    fun gatePassedRecorder() = GatePassedRecorder()

    @Bean
    fun blockingHook() = GateVerificationHook { context ->
        if (context.stage == "BLOCKED") listOf(Violation(ViolationCode.HOOK_VIOLATION, "훅 거부")) else emptyList()
    }
}

@CoreJpaTest
@Import(RevisionTestConfiguration::class, GateTestConfiguration::class)
class BaselineGatePassParticipantTest(
    @Autowired private val chain: GatePassChain,
    @Autowired private val baselines: BaselineQueryService,
    @Autowired private val verification: GateVerificationService,
    @Autowired private val publisher: GatePassedEventPublisher,
    @Autowired private val extra: ExtraParticipant,
    @Autowired private val recorder: GatePassedRecorder,
    @Autowired private val data: CoreTestData,
) {
    @BeforeEach
    fun reset() {
        extra.extra = emptyList()
        extra.failure = null
        recorder.committed.clear()
    }

    @Test
    fun `RELEASED 리비전을 Baseline 한 건으로 고정한다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val refs = List(2) { data.released(actor, scope).ownerRef }

        val result = data.inTx {
            chain.pass(GatePassContext(scope, "g-1", "PLAN", actor.userId, refs)).also { publisher.publish(scope.id, "g-1", it, actor.userId) }
        }

        val saved = baselines.find(result.baselineId)!!
        assertThat(saved.scopeRef).isEqualTo(scope)
        assertThat(saved.createdBy).isEqualTo(actor.userId)
        assertThat(saved.items).containsExactlyInAnyOrderElementsOf(refs)
        assertThat(baselines.count(scope)).isEqualTo(1)
        assertThat(recorder.committed.single().baselineId).isEqualTo(result.baselineId)
    }

    @Test
    fun `앞선 참여자가 확정한 참조까지 같은 스냅샷에 담는다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val own = data.released(actor, scope).ownerRef
        val added = data.released(actor, scope).ownerRef
        extra.extra = listOf(added)

        val result = data.inTx { chain.pass(GatePassContext(scope, "g-1", "PLAN", actor.userId, listOf(own))) }

        assertThat(baselines.find(result.baselineId)!!.items).containsExactlyInAnyOrder(own, added)
        assertThat(result.revisionRefs).containsExactly(own, added)
    }

    @Test
    fun `참여자 실패 시 스냅샷과 통과 알림이 남지 않는다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val ref = data.released(actor, scope).ownerRef

        extra.failure = IllegalStateException("BOM 잠금 실패")
        assertThatThrownBy { data.inTx { chain.pass(GatePassContext(scope, "g-1", "PLAN", actor.userId, listOf(ref))) } }
            .hasMessage("BOM 잠금 실패")
        extra.failure = null
        assertThatThrownBy {
            data.inTx {
                publisher.publish(scope.id, "g-1", chain.pass(GatePassContext(scope, "g-1", "PLAN", actor.userId, listOf(ref))), actor.userId)
                error("연결 실패")
            }
        }.hasMessage("연결 실패")

        assertThat(baselines.count(scope)).isZero()
        assertThat(recorder.committed).isEmpty()
    }

    @Test
    fun `미승인·소유자 불일치·빈 근거는 GATE_BLOCKED다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val draft = data.draft(actor, scope)
        val released = data.released(actor, scope)
        val foreign = data.newOwner().withRevision(released.id)

        assertBlocked(ViolationCode.DELIVERABLE_NOT_APPROVED) { pass(scope, actor.userId, listOf(draft.ownerRef)) }
        assertBlocked(ViolationCode.EVIDENCE_CHANGED) { pass(scope, actor.userId, listOf(foreign)) }
        assertBlocked(ViolationCode.REQUIRED_DELIVERABLE_MISSING) { pass(scope, actor.userId, emptyList()) }
        assertThat(baselines.count(scope)).isZero()
    }

    @Test
    fun `같은 게이트의 Baseline은 두 번 만들 수 없다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val ref = data.released(actor, scope).ownerRef
        pass(scope, actor.userId, listOf(ref))

        assertThatThrownBy { pass(scope, actor.userId, listOf(ref)) }.isInstanceOf(DataIntegrityViolationException::class.java)
        assertThat(baselines.count(scope)).isEqualTo(1)
    }

    @Test
    fun `트랜잭션 없이 통과 체인을 실행할 수 없다`() {
        assertThatThrownBy { chain.pass(GatePassContext(data.newScope(), "g-1", "PLAN", "u", emptyList())) }
            .isInstanceOf(IllegalTransactionStateException::class.java)
    }

    @Test
    fun `검증 훅의 위반을 모으고 context는 불변 사본이다`() {
        val refs = mutableListOf(data.newOwner())
        val context = GateContext("p-1", "g-1", "BLOCKED", "u-1", refs, emptyList())
        refs.clear()

        assertThat(context.revisionRefs).hasSize(1)
        assertThat(verification.verify(context).map { it.code }).containsExactly(ViolationCode.HOOK_VIOLATION)
        assertThat(verification.verify(GateContext("p-1", "g-1", "PLAN", "u-1", refs, emptyList()))).isEmpty()
    }

    private fun pass(scope: studio.plm.core.common.ScopeRef, actorId: String, refs: List<ExternalArtifactRef>) =
        data.inTx { chain.pass(GatePassContext(scope, "g-1", "PLAN", actorId, refs)) }

    private fun assertBlocked(code: ViolationCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { e ->
            assertThat(e.code).isEqualTo(ErrorCode.GATE_BLOCKED)
            assertThat(e.violations.map { it.code }).contains(code)
        }
    }
}
