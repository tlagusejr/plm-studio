package studio.plm.core.revision

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.transaction.IllegalTransactionStateException
import org.springframework.transaction.event.TransactionPhase
import org.springframework.transaction.event.TransactionalEventListener
import studio.plm.core.CoreJpaTest
import studio.plm.core.CoreTestData
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import java.util.concurrent.CopyOnWriteArrayList

/** PMS의 (v1,1), (v2,1) 순서를 흉내 낸 테스트 체계. */
class NumericRevisionScheme(override val module: String = "PMS") : RevisionScheme {
    override fun next(latest: RevisionNumber?, change: RevisionChange) =
        RevisionNumber("v${(latest?.label?.removePrefix("v")?.toInt() ?: 0) + 1}", 1)
}

class RevisionEventRecorder {
    val committed = CopyOnWriteArrayList<RevisionStateChangedEvent>()

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    fun on(event: RevisionStateChangedEvent) {
        committed += event
    }
}

@TestConfiguration
class RevisionTestConfiguration {
    @Bean
    fun numericRevisionScheme() = NumericRevisionScheme()

    @Bean
    fun revisionEventRecorder() = RevisionEventRecorder()
}

@CoreJpaTest
@Import(RevisionTestConfiguration::class)
class RevisionServiceTest(
    @Autowired private val revisions: RevisionService,
    @Autowired private val repository: CoreRevisionRepository,
    @Autowired private val recorder: RevisionEventRecorder,
    @Autowired private val data: CoreTestData,
) {
    @BeforeEach
    fun reset() = recorder.committed.clear()

    @Test
    fun `RELEASED 전이는 커밋 후 이벤트를 한 번 발행한다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val revision = data.released(actor, scope)

        val event = recorder.committed.single()
        assertThat(event.revisionId).isEqualTo(revision.id)
        assertThat(event.ownerRef).isEqualTo(revision.ownerRef)
        assertThat(event.scopeRef).isEqualTo(scope)
        assertThat(event.lifecycleState).isEqualTo(LifecycleState.RELEASED)
        assertThat(event.revisionLabel).isEqualTo("v1")
        assertThat(event.iteration).isEqualTo(1)
        assertThat(event.sha256).isEqualTo("a".repeat(64))
        assertThat(event.actorId).isEqualTo(actor.userId)
    }

    @Test
    fun `OBSOLETE 전이도 이벤트를 발행하고 그 밖의 전이는 발행하지 않는다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val draft = data.draft(actor, scope, file = null)
        data.inTx { revisions.transition(draft.id, LifecycleState.IN_REVIEW, scope, actor) }
        data.inTx { revisions.transition(draft.id, LifecycleState.REJECTED, scope, actor) }
        assertThat(recorder.committed).isEmpty()

        data.inTx { revisions.transition(draft.id, LifecycleState.OBSOLETE, scope, actor) }

        assertThat(recorder.committed.single().lifecycleState).isEqualTo(LifecycleState.OBSOLETE)
        assertThat(recorder.committed.single().sha256).isNull()
    }

    @Test
    fun `롤백된 RELEASED 전이는 구독자에게 전달되지 않는다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val draft = data.draft(actor, scope)
        assertThatThrownBy {
            data.inTx {
                revisions.transition(draft.id, LifecycleState.IN_REVIEW, scope, actor)
                revisions.transition(draft.id, LifecycleState.RELEASED, scope, actor)
                error("후속 실패")
            }
        }.hasMessage("후속 실패")

        assertThat(recorder.committed).isEmpty()
        assertThat(revisions.find(draft.id)!!.lifecycleState).isEqualTo(LifecycleState.IN_WORK)
    }

    @Test
    fun `RELEASED 리비전은 상태와 파일 메타를 포함해 바꿀 수 없다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val released = data.released(actor, scope)

        LifecycleState.entries.forEach { target ->
            assertThatThrownBy { data.inTx { revisions.transition(released.id, target, scope, actor) } }.hasCode(ErrorCode.INVALID_TRANSITION)
        }
        assertThatThrownBy { data.inTx { revisions.attachFile(released.id, scope, CoreTestData.SAMPLE_FILE, actor) } }
            .hasCode(ErrorCode.INVALID_TRANSITION)
        assertThat(revisions.find(released.id)).isEqualTo(released)
    }

    @Test
    fun `파일을 붙이며 적는 메모는 작성 중인 리비전에만 남는다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val draft = data.draft(actor, scope, file = null)
        assertThat(data.inTx { revisions.attachFile(draft.id, scope, CoreTestData.SAMPLE_FILE, actor, "첫 파일") }.note).isEqualTo("첫 파일")
        assertThat(revisions.find(draft.id)!!.note).isEqualTo("첫 파일")

        listOf(LifecycleState.IN_REVIEW, LifecycleState.RELEASED).forEach { state ->
            val frozen = data.draft(actor, scope, file = null)
            data.inTx {
                revisions.transition(frozen.id, LifecycleState.IN_REVIEW, scope, actor)
                if (state != LifecycleState.IN_REVIEW) revisions.transition(frozen.id, state, scope, actor)
            }
            val before = revisions.find(frozen.id)
            assertThatThrownBy { data.inTx { revisions.attachFile(frozen.id, scope, CoreTestData.SAMPLE_FILE, actor, "늦은 메모") } }
                .hasCode(ErrorCode.INVALID_TRANSITION)
            assertThat(revisions.find(frozen.id)).isEqualTo(before)
        }
    }

    @Test
    fun `서비스를 우회한 RELEASED 행의 수정과 삭제도 거부한다`() {
        val actor = data.newActor()
        val released = data.released(actor, data.newScope())

        assertThatThrownBy {
            data.inTx {
                val entity = repository.findById(released.id).get()
                org.springframework.test.util.ReflectionTestUtils.setField(entity, "lifecycleState", LifecycleState.IN_WORK)
                repository.saveAndFlush(entity)
            }
        }.hasStackTraceContaining("변경하거나 삭제할 수 없습니다")
        assertThatThrownBy { data.inTx { repository.deleteById(released.id); repository.flush() } }
            .hasStackTraceContaining("변경하거나 삭제할 수 없습니다")
        assertThat(revisions.find(released.id)).isEqualTo(released)
    }

    @Test
    fun `새 개정은 이전 리비전과 파일 메타를 보존하고 순번으로 최신본을 고른다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val owner = data.newOwner()
        val first = data.released(actor, scope, owner)
        repeat(9) { index ->
            data.draft(actor, scope, owner, CoreTestData.SAMPLE_FILE.copy(sha256 = "b".repeat(63) + index))
        }

        val latest = revisions.findLatest(owner)!!
        assertThat(latest.revisionLabel).isEqualTo("v10")
        assertThat(latest.sequenceNo).isEqualTo(10)
        assertThat(revisions.findLatest("PMS", "DELIVERABLE", listOf(owner.entityId))[owner.entityId]).isEqualTo(latest)
        assertThat(revisions.history(owner).map { it.revisionLabel }).containsExactlyElementsOf((10 downTo 1).map { "v$it" })
        assertThat(revisions.find(first.id)).isEqualTo(first)
    }

    @Test
    fun `부록 A 슬롯은 비워 둘 수 있고 값이 있으면 보존한다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val plain = data.draft(actor, scope).file!!
        assertThat(plain.mimeType).isNull()
        assertThat(plain.storageKey).isNull()

        val slotted = CoreTestData.SAMPLE_FILE.copy(mimeType = "application/pdf", storageKey = "plm/req-v1.pdf")
        val saved = revisions.find(data.draft(actor, scope, file = slotted).id)!!.file!!
        assertThat(saved.mimeType).isEqualTo("application/pdf")
        assertThat(saved.storageKey).isEqualTo("plm/req-v1.pdf")
    }

    @Test
    fun `파일 메타 형식과 리비전당 한 건 제한을 검증한다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val bad = FileMetaInput("../a.pdf", -1, "A".repeat(64))
        assertThatThrownBy { data.draft(actor, scope, file = bad) }.isInstanceOfSatisfying(PlmException::class.java) { e ->
            assertThat(e.violations.map { it.field }).containsExactly("fileName", "sizeBytes", "sha256")
            assertThat(e.violations.map { it.code }).contains(ViolationCode.INVALID_FORMAT, ViolationCode.OUT_OF_RANGE)
        }
        val draft = data.draft(actor, scope)
        assertThatThrownBy { data.inTx { revisions.attachFile(draft.id, scope, CoreTestData.SAMPLE_FILE, actor) } }
            .hasCode(ErrorCode.DUPLICATE)
    }

    @Test
    fun `결재 중에는 새 개정을 만들 수 없다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val owner = data.newOwner()
        val draft = data.draft(actor, scope, owner)
        data.inTx { revisions.transition(draft.id, LifecycleState.IN_REVIEW, scope, actor) }

        assertThatThrownBy { data.draft(actor, scope, owner) }.hasCode(ErrorCode.INVALID_TRANSITION)
    }

    @Test
    fun `쓰기 메서드는 트랜잭션 없이 호출할 수 없다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val draft = data.draft(actor, scope)
        assertThatThrownBy { revisions.transition(draft.id, LifecycleState.IN_REVIEW, scope, actor) }
            .isInstanceOf(IllegalTransactionStateException::class.java)
    }

    private fun org.assertj.core.api.AbstractThrowableAssert<*, *>.hasCode(code: ErrorCode) =
        isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
}
