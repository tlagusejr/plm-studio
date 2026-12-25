package studio.plm.pdm.shared

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import studio.plm.core.approval.ApprovalCommandFacade
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.SubmitApprovalCommand
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.link.ObjectRefResolution
import studio.plm.core.link.ObjectRefResolver
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.testkit.UserDeactivator
import studio.plm.core.user.SystemRole
import studio.plm.pdm.PdmJpaTest
import studio.plm.pdm.PdmTestData
import studio.plm.pdm.TestScope
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmMembershipGuard
import studio.plm.pdm.api.PdmReference
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import studio.plm.pdm.api.fake.EnablePdmPortFakes
import studio.plm.pdm.api.fake.FakeReferenceReader
import studio.plm.pdm.api.fake.FakeReleaseTarget
import studio.plm.pdm.api.fake.RecordingPdmApprovalSubject
import java.util.UUID

/** 실제 H2에서 공통 접근·결재·릴리스·참조 라우터를 확인한다. 상대 기능은 대역이다. */
@PdmJpaTest
@EnablePdmPortFakes
@Import(PdmSharedTest.Fakes::class)
class PdmSharedTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val access: PdmAccess,
    @Autowired private val scopes: PdmScopeService,
    @Autowired private val deactivator: UserDeactivator,
    @Autowired private val engine: ApprovalEngine,
    @Autowired private val facade: ApprovalCommandFacade,
    @Autowired private val coordinator: PdmReleaseCoordinator,
    @Autowired private val revisions: RevisionService,
    @Autowired private val resolver: ObjectRefResolver,
    @Autowired private val audit: AuditLogService,
    @Autowired private val capture: SqlCountCapture,
    @Autowired private val eco: RecordingPdmApprovalSubject,
    @Autowired private val partTarget: FakeReleaseTarget,
    @Autowired private val bomTarget: FakeReleaseTarget,
    @Autowired private val parts: FakeReferenceReader,
    @Autowired private val guard: SwitchableGuard,
) {
    class SwitchableGuard : PdmMembershipGuard {
        var blocked: String? = null
        override fun blockers(scopeId: String, userId: String) =
            if (userId == blocked) listOf(Violation(ViolationCode.MEMBER_HAS_DRAFTS, "초안이 남아 있습니다.", "userId", userId)) else emptyList()
    }

    /** pdm.shared는 테스트 클래스까지 스캔되므로 설정 애너테이션을 붙이지 않는다. @Import로 이 테스트에만 등록한다. */
    class Fakes {
        @Bean fun eco() = RecordingPdmApprovalSubject(PdmRefs.ECO)
        @Bean fun partTarget() = FakeReleaseTarget(PdmRefs.PART)
        @Bean fun bomTarget() = FakeReleaseTarget(PdmRefs.BOM)
        @Bean fun parts() = FakeReferenceReader(PdmRefs.PART)
        @Bean fun guard() = SwitchableGuard()
    }

    private lateinit var scope: TestScope

    @BeforeEach
    fun setUp() {
        eco.calls.clear()
        partTarget.clear()
        bomTarget.clear()
        guard.blocked = null
        scope = data.scope()
    }

    @Test
    fun `실제 빈이 있으면 접근 대역은 등록되지 않는다`() {
        assertThat(org.springframework.aop.support.AopUtils.getTargetClass(access)).isEqualTo(PdmAccessService::class.java)
    }

    @Test
    fun `쓰기의 첫 SQL은 범위 루트 잠금이고 성공당 버전이 1 오른다`() {
        val sql = capture.capture {
            data.inTx {
                access.lockForWrite(scope.id, scope.editor, scope.version) {}
                assertThat(access.finishWrite(scope.id)).isEqualTo(scope.version + 1)
            }
        }
        val first = sql.firstStatementPerTransaction().single()
        assertThat(first.isForUpdate && first.touches("pdm_scope")).describedAs(sql.toString()).isTrue()
        assertThat(first.sql!!.lowercase()).doesNotContain(" join ")
        assertThat(access.requireRead(scope.id, scope.viewer).version).isEqualTo(scope.version + 1)
    }

    @Test
    fun `존재와 권한을 버전보다 먼저 확인하고 비활성 사용자를 거부한다`() {
        val stale = scope.version - 1
        assertCode(ErrorCode.NOT_FOUND) { lock("none", stale) }
        assertCode(ErrorCode.FORBIDDEN) { data.inTx { access.lockForWrite(scope.id, data.actor("out"), stale) {} } }
        assertCode(ErrorCode.NOT_FOUND) { data.inTx { access.lockForWrite(scope.id, scope.editor, stale) { throw PlmException.notFound() } } }
        assertCode(ErrorCode.STALE_VERSION) { lock(scope.id, stale) }
        deactivator.deactivate(scope.editor.userId)
        assertCode(ErrorCode.FORBIDDEN) { lock(scope.id, scope.version) }
        assertCode(ErrorCode.FORBIDDEN) { access.requireRead(scope.id, scope.editor) }
        assertThat(access.findReadable(setOf(scope.id), scope.editor)).isEmpty()
        val admin = data.actor("admin", SystemRole.ADMIN)
        assertThat(access.requireRead(scope.id, admin).role).isNull()
        assertCode(ErrorCode.FORBIDDEN) { data.inTx { access.lockForWrite(scope.id, admin, scope.version) {} } }
    }

    @Test
    fun `실패하면 버전과 감사가 함께 롤백되고 finishWrite 누락과 중복은 거부된다`() {
        val before = audit.list(PdmRefs.scope(scope.id)).size
        assertThatThrownBy {
            data.inTx {
                access.lockForWrite(scope.id, scope.editor, scope.version) {}
                audit.record(scope.editor.userId, PdmRefs.scope(scope.id), PdmRefs.ref(PdmRefs.PART, "p"), "X")
                access.finishWrite(scope.id)
                access.finishWrite(scope.id)
            }
        }.isInstanceOf(IllegalStateException::class.java)
        assertThat(access.requireRead(scope.id, scope.editor).version).isEqualTo(scope.version)
        assertThat(audit.list(PdmRefs.scope(scope.id))).hasSize(before)
    }

    @Test
    fun `멤버 변경은 MANAGER만 하고 남은 업무와 소유자를 지킨다`() {
        assertCode(ErrorCode.FORBIDDEN) { scopes.putMember(scope.id, scope.viewer.userId, PdmRole.EDITOR, scope.editor, scope.version) }
        assertViolation(ViolationCode.OWNER_ROLE_FIXED) { scopes.deleteMember(scope.id, scope.manager.userId, scope.manager, scope.version) }
        guard.blocked = scope.editor.userId
        assertViolation(ViolationCode.MEMBER_HAS_DRAFTS) { scopes.deleteMember(scope.id, scope.editor.userId, scope.manager, scope.version) }
        assertViolation(ViolationCode.MEMBER_HAS_DRAFTS) { scopes.putMember(scope.id, scope.editor.userId, PdmRole.VIEWER, scope.manager, scope.version) }
        submit()
        assertViolation(ViolationCode.MEMBER_PENDING_APPROVER) { scopes.deleteMember(scope.id, scope.approver2.userId, scope.manager, scope.version) }
        assertThat(access.requireRead(scope.id, scope.manager).version).isEqualTo(scope.version)
        assertThat(scopes.deleteMember(scope.id, scope.viewer.userId, scope.manager, scope.version).scopeVersion).isEqualTo(scope.version + 1)
        assertCode(ErrorCode.FORBIDDEN) { scopes.get(scope.id, scope.viewer) }
    }

    @Test
    fun `결재 결정은 범위와 대상, 요청과 단계 순으로 잠근다`() {
        val id = submit()
        val sql = capture.capture { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver, scope.version) }
        val locks = sql.statements.filter { it.isForUpdate }
        assertThat(locks.map { l -> listOf("pdm_scope", "core_approval_request", "core_approval_step").first { l.touches(it) } })
            .containsExactly("pdm_scope", "core_approval_request", "core_approval_step")
        assertThat(eco.calls).containsExactly("submitted", "lock:APPROVE")
        val done = facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver2, scope.version + 1)
        assertThat(done.approval.status).isEqualTo(ApprovalStatus.APPROVED)
        assertThat(done.scopeVersion).isEqualTo(scope.version + 2)
        assertThat(eco.calls).containsExactly("submitted", "lock:APPROVE", "lock:APPROVE", "approved")
    }

    @Test
    fun `결재 권한은 버전보다 먼저 확인하고 회수는 상신자만 한다`() {
        val id = submit()
        assertCode(ErrorCode.FORBIDDEN) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.viewer, 0) }
        assertCode(ErrorCode.FORBIDDEN) { facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.manager, 0) }
        assertCode(ErrorCode.STALE_VERSION) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver, 0) }
        assertCode(ErrorCode.FORBIDDEN) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver2, scope.version) }
        val withdrawn = facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.editor, scope.version)
        assertThat(withdrawn.approval.status).isEqualTo(ApprovalStatus.WITHDRAWN)
        assertThat(eco.calls.last()).isEqualTo("withdrawn")
    }

    @Test
    fun `릴리스는 유형과 ID 순으로 잠그고 동결과 복귀, 일괄 발행을 한다`() {
        val items = listOf(target(partTarget), target(bomTarget), target(partTarget))
        write {
            coordinator.lock(scope.id, items)
            coordinator.requireValid(scope.id, items, LifecycleState.IN_WORK)
            coordinator.freeze(scope.id, items, scope.editor)
        }
        assertThat(partTarget.lockCalls.single()).isSorted().hasSize(2)
        assertThat(states(items)).containsOnly(LifecycleState.IN_REVIEW)
        write { coordinator.reopen(scope.id, items, scope.editor) }
        assertThat(states(items)).containsOnly(LifecycleState.IN_WORK)
        write { coordinator.freeze(scope.id, items, scope.editor) }
        write {
            coordinator.requireValid(scope.id, items, LifecycleState.IN_REVIEW)
            coordinator.release(scope.id, items, scope.approver)
        }
        assertThat(states(items)).containsOnly(LifecycleState.RELEASED)
        assertCode(ErrorCode.INVALID_TRANSITION) { write { coordinator.reopen(scope.id, items, scope.editor) } }
        assertThat(coordinator.describe(scope.id, items).keys).containsExactlyInAnyOrderElementsOf(items.map { it.toRevisionId })
    }

    @Test
    fun `유효하지 않은 대상이 하나라도 있으면 전체를 막는다`() {
        val good = target(partTarget)
        val old = target(partTarget)
        data.revision(scope, PdmRefs.ref(PdmRefs.PART, old.entityId), RevisionChange.NEW_ITERATION)
        assertReleaseBlocked(ViolationCode.REVISION_NOT_LATEST, good, old)
        assertReleaseBlocked(ViolationCode.REFERENCE_NOT_FOUND, good, good.copy(entityId = old.entityId))
        assertReleaseBlocked(ViolationCode.DUPLICATE_VALUE, good, good)
        assertReleaseBlocked(ViolationCode.REFERENCE_NOT_FOUND, good.copy(fromRevisionId = good.toRevisionId))
        assertReleaseBlocked(ViolationCode.REQUIRED)
        partTarget.violations += Violation(ViolationCode.COMPONENT_NOT_RELEASED, "하위 미발행", "items", good.entityId)
        assertReleaseBlocked(ViolationCode.COMPONENT_NOT_RELEASED, good)
        assertThat(states(listOf(good))).containsOnly(LifecycleState.IN_WORK)
        assertCode(ErrorCode.NOT_FOUND) { write { coordinator.lock(scope.id, listOf(good.copy(entityType = PdmRefs.DOCUMENT))) } }
    }

    @Test
    fun `릴리스된 적이 있는 대상은 가장 최근에 릴리스된 개정을 변경 전 개정으로 지정해야 한다`() {
        val first = target(partTarget)
        data.release(scope, first.toRevisionId)
        val second = next(first)

        assertReleaseBlocked(ViolationCode.REQUIRED, second)
        write { coordinator.requireValid(scope.id, listOf(second.copy(fromRevisionId = first.toRevisionId)), LifecycleState.IN_WORK) }

        data.release(scope, second.toRevisionId)
        val third = next(first)
        assertReleaseBlocked(ViolationCode.REVISION_NOT_LATEST, third.copy(fromRevisionId = first.toRevisionId))
        write { coordinator.requireValid(scope.id, listOf(third.copy(fromRevisionId = second.toRevisionId)), LifecycleState.IN_WORK) }
        assertThat(states(listOf(third))).containsOnly(LifecycleState.IN_WORK)
    }

    @Test
    fun `참조 라우터는 권한을 확인하고 고정 개정을 최신본으로 바꾸지 않는다`() {
        val id = UUID.randomUUID().toString()
        parts.put(id, PdmReference(scope.id, "P-1 A.1", "r1"))
        parts.put(id, PdmReference(scope.id, "P-1 A.2", "r2"))
        val ref = PdmRefs.ref(PdmRefs.PART, id)
        assertThat(resolver.resolve(ref, scope.viewer)).isEqualTo(ObjectRefResolution.Resolved(ref.withRevision("r2"), "P-1 A.2"))
        assertThat(resolver.resolve(ref.withRevision("r1"), scope.viewer)).isEqualTo(ObjectRefResolution.Resolved(ref.withRevision("r1"), "P-1 A.1"))
        assertThat(resolver.resolve(ref.withRevision("gone"), scope.viewer)).isEqualTo(ObjectRefResolution.NotFound)
        assertThat(resolver.resolve(ref, data.actor("out"))).isEqualTo(ObjectRefResolution.Forbidden)
        assertThat(resolver.resolve(PdmRefs.ref(PdmRefs.DOCUMENT, id), scope.viewer)).isEqualTo(ObjectRefResolution.NotFound)
    }

    private fun lock(id: String, version: Long) = data.inTx { access.lockForWrite(id, scope.editor, version) {} }

    private fun write(block: () -> Unit) {
        data.inTx {
            access.lockForWrite(scope.id, scope.editor, scope.version) {}
            block()
            access.finishWrite(scope.id)
        }.also { scope.version = it }
    }

    private fun submit(): String {
        lateinit var id: String
        write {
            val ids = listOf(scope.approver.userId, scope.approver2.userId)
            access.requireApprovers(scope.id, ids)
            id = engine.submit(SubmitApprovalCommand(PdmRefs.ref(PdmRefs.ECO, UUID.randomUUID().toString()), PdmRefs.scope(scope.id), "ECO-1", ids, scope.editor)).id
        }
        return id
    }

    private fun target(fake: FakeReleaseTarget): ReleaseItem {
        val id = UUID.randomUUID().toString()
        val rev = data.revision(scope, PdmRefs.ref(fake.entityType, id))
        fake.put(scope.id, ReleaseRevisionInfo(fake.entityType, id, "N-1", "대상", rev.id, rev.revisionLabel, rev.iteration, rev.lifecycleState))
        return ReleaseItem(fake.entityType, id, null, rev.id)
    }

    /** 같은 대상의 다음 정식 개정. 변경 전 개정은 비워 둔다. */
    private fun next(item: ReleaseItem): ReleaseItem =
        item.copy(fromRevisionId = null, toRevisionId = data.revision(scope, PdmRefs.ref(item.entityType, item.entityId)).id)

    private fun states(items: List<ReleaseItem>) = revisions.findAll(items.map { it.toRevisionId }).values.map { it.lifecycleState }

    private fun assertReleaseBlocked(code: ViolationCode, vararg items: ReleaseItem) =
        assertViolation(code, ErrorCode.RELEASE_BLOCKED) { write { coordinator.requireValid(scope.id, items.toList(), LifecycleState.IN_WORK) } }

    private fun assertViolation(code: ViolationCode, error: ErrorCode = ErrorCode.REFERENCE_IN_USE, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(error)
            assertThat(it.violations.map { v -> v.code }).contains(code)
        }
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }
}
