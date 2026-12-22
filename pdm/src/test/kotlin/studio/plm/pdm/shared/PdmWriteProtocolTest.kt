package studio.plm.pdm.shared

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.ObjectProvider
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.core.approval.ApprovalCommandFacade
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.ApprovalQueryService
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.ApprovalStepStatus
import studio.plm.core.approval.ApprovalTransitionContext
import studio.plm.core.approval.SubmitApprovalCommand
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.testkit.SqlCaptureResult
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.testkit.SqlEventType
import studio.plm.pdm.PdmJpaTest
import studio.plm.pdm.PdmTestData
import studio.plm.pdm.TestScope
import studio.plm.pdm.api.LockedPdmScope
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmApprovalSubject
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmReleaseTarget
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import java.util.UUID

/** 쓰기 규약의 반례를 실제 H2 트랜잭션과 SQL로 확인한다. 마스터 잠금도 실제 행으로 한다. */
@PdmJpaTest
@Import(PdmWriteProtocolTest.Fixtures::class)
class PdmWriteProtocolTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val access: PdmAccess,
    @Autowired private val engine: ApprovalEngine,
    @Autowired private val facade: ApprovalCommandFacade,
    @Autowired private val approvals: ApprovalQueryService,
    @Autowired private val coordinator: PdmReleaseCoordinator,
    @Autowired private val revisions: RevisionService,
    @Autowired private val audit: AuditLogService,
    @Autowired private val capture: SqlCountCapture,
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val eco: EcoFixture,
) {
    /** A의 마스터를 대신하는 실제 테이블. SQL 순서를 기록으로 남긴다. */
    class TableTarget(override val entityType: String, private val jdbc: JdbcTemplate) : PdmReleaseTarget {
        private val table = "fixture_${entityType.lowercase()}"

        init {
            jdbc.execute("create table if not exists $table (id varchar(36) primary key)")
        }

        fun insert(id: String) = jdbc.update("insert into $table (id) values (?)", id)

        override fun lockAll(scopeId: String, entityIds: List<String>) =
            entityIds.forEach { jdbc.queryForObject("select id from $table where id = ? for update", String::class.java, it) }

        override fun describe(scopeId: String, revisionIds: Set<String>): Map<String, ReleaseRevisionInfo> = emptyMap()

        override fun validate(scopeId: String, items: List<ReleaseItem>, plannedRevisionIds: Set<String>): List<Violation> = emptyList()
    }

    /** 계약 문서 5절의 ECO 흐름을 그대로 따르는 결재 대상. */
    class EcoFixture(private val coordinators: ObjectProvider<PdmReleaseCoordinator>) : PdmApprovalSubject {
        override val entityType = PdmRefs.ECO
        var items: List<ReleaseItem> = emptyList()
        private val coordinator get() = coordinators.getObject()

        override fun lockForDecision(scope: LockedPdmScope, approvalId: String, subject: ExternalArtifactRef, decision: ApprovalDecision) =
            coordinator.lock(scope.scopeId, items)

        override fun onSubmitted(context: ApprovalTransitionContext) = coordinator.freeze(context.scope.id, items, context.actor)
        override fun onRejected(context: ApprovalTransitionContext) = coordinator.reopen(context.scope.id, items, context.actor)
        override fun onWithdrawn(context: ApprovalTransitionContext) = coordinator.reopen(context.scope.id, items, context.actor)
        override fun onApproved(context: ApprovalTransitionContext) {
            coordinator.requireValid(context.scope.id, items, LifecycleState.IN_REVIEW)
            coordinator.release(context.scope.id, items, context.actor)
        }
    }

    /** pdm.shared는 테스트 클래스까지 스캔되므로 설정 애너테이션을 붙이지 않는다. @Import로 이 테스트에만 등록한다. */
    class Fixtures {
        @Bean fun partTable(jdbc: JdbcTemplate) = TableTarget(PdmRefs.PART, jdbc)
        @Bean fun bomTable(jdbc: JdbcTemplate) = TableTarget(PdmRefs.BOM, jdbc)
        @Bean fun ecoFixture(coordinators: ObjectProvider<PdmReleaseCoordinator>) = EcoFixture(coordinators)
    }

    @Autowired private lateinit var tables: List<TableTarget>
    private lateinit var scope: TestScope

    @BeforeEach
    fun setUp() {
        scope = data.scope()
        eco.items = emptyList()
    }

    @Test
    fun `차례가 아닌 결재자는 낡은 버전이어도 403이고 아무것도 바뀌지 않는다`() {
        eco.items = listOf(item(PdmRefs.PART))
        val id = submit()
        val before = snapshot(id)
        listOf(ApprovalDecision.APPROVE to null, ApprovalDecision.REJECT to "사유").forEach { (decision, comment) ->
            listOf(scope.version - 1, scope.version).forEach { version ->
                assertCode(ErrorCode.FORBIDDEN) { facade.decide(id, decision, comment, scope.approver2, version) }
                assertThat(snapshot(id)).isEqualTo(before)
            }
        }
        // 현재 결재자는 낡은 버전이면 409이고, 자기 차례가 지난 뒤에는 403이다.
        assertCode(ErrorCode.STALE_VERSION) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver, scope.version - 1) }
        assertThat(snapshot(id)).isEqualTo(before)
        facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver, scope.version)
        assertCode(ErrorCode.FORBIDDEN) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver, scope.version) }
        assertCode(ErrorCode.STALE_VERSION) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver2, scope.version) }
        // 끝난 결재는 순번으로 막지 않고 버전과 전이로 판정한다.
        assertThat(facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver2, scope.version + 1).approval.status).isEqualTo(ApprovalStatus.APPROVED)
        assertCode(ErrorCode.STALE_VERSION) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver2, scope.version + 1) }
        assertCode(ErrorCode.INVALID_TRANSITION) { facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver2, scope.version + 2) }
    }

    @Test
    fun `편집 권한을 잃은 상신자는 회수할 수 없고 아무것도 바뀌지 않는다`() {
        eco.items = listOf(item(PdmRefs.PART), item(PdmRefs.BOM))
        val id = submit()
        scope.version = facade.decide(id, ApprovalDecision.APPROVE, null, scope.approver, scope.version).scopeVersion
        val before = snapshot(id)
        listOf(PdmRole.VIEWER, PdmRole.APPROVER).forEach { role ->
            setRole(role)
            listOf(scope.version, scope.version - 1).forEach { version ->
                assertCode(ErrorCode.FORBIDDEN) { facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.editor, version) }
                assertThat(snapshot(id)).describedAs("$role v$version").isEqualTo(before)
            }
        }
        // 상신자가 강등돼도 현재 결재자의 반려는 그대로 된다.
        scope.version = facade.decide(id, ApprovalDecision.REJECT, "사유", scope.approver2, scope.version).scopeVersion
        assertThat(states()).containsOnly(LifecycleState.IN_WORK)
        assertCode(ErrorCode.FORBIDDEN) { facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.editor, scope.version) }
    }

    @Test
    fun `편집 권한이 있는 상신자는 대기 중에만 회수하고 끝난 결재는 버전과 전이로 거부된다`() {
        eco.items = listOf(item(PdmRefs.PART))
        listOf(PdmRole.EDITOR, PdmRole.MANAGER).forEach { role ->
            setRole(role)
            val id = submit()
            assertCode(ErrorCode.STALE_VERSION) { facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.editor, scope.version - 1) }
            val done = facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.editor, scope.version)
            assertThat(done.approval.status).isEqualTo(ApprovalStatus.WITHDRAWN)
            assertThat(states()).containsOnly(LifecycleState.IN_WORK)
            assertCode(ErrorCode.STALE_VERSION) { facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.editor, scope.version) }
            scope.version = done.scopeVersion
            val before = snapshot(id)
            assertCode(ErrorCode.INVALID_TRANSITION) { facade.decide(id, ApprovalDecision.WITHDRAW, null, scope.editor, scope.version) }
            assertThat(snapshot(id)).isEqualTo(before)
        }
    }

    @Test
    fun `finishWrite를 빠뜨리면 커밋하지 못하고 감사와 상태, 버전이 모두 롤백된다`() {
        val owner = PdmRefs.ref(PdmRefs.PART, UUID.randomUUID().toString())
        val audits = data.inTx { audit.list(PdmRefs.scope(scope.id)).size }
        val mark = capture.mark()
        assertThatThrownBy {
            data.inTx {
                access.lockForWrite(scope.id, scope.editor, scope.version) {}
                revisions.create(CreateRevisionCommand(owner, PdmRefs.scope(scope.id), null, null, scope.editor))
                audit.record(scope.editor.userId, PdmRefs.scope(scope.id), owner, "X")
            }
        }.isInstanceOf(IllegalStateException::class.java).hasMessageContaining("finishWrite")
        val ended = capture.since(mark)
        assertThat(ended.insertCount).describedAs("롤백할 쓰기가 실제로 실행돼야 한다").isGreaterThan(0)
        assertThat(ended.events.map { it.type }).contains(SqlEventType.ROLLBACK).doesNotContain(SqlEventType.COMMIT)
        data.inTx {
            assertThat(audit.list(PdmRefs.scope(scope.id))).hasSize(audits)
            assertThat(revisions.history(owner)).isEmpty()
            assertThat(access.requireRead(scope.id, scope.editor).version).isEqualTo(scope.version)
        }
        // 실패한 트랜잭션의 표시가 다음 쓰기에 남지 않는다.
        write {}
        assertThat(access.requireRead(scope.id, scope.editor).version).isEqualTo(scope.version)
    }

    @Test
    fun `상신과 결재는 범위, 대상 마스터와 개정, 결재 요청과 단계 순으로 잠근다`() {
        val first = item(PdmRefs.PART)
        write { revisions.transition(first.toRevisionId, LifecycleState.IN_REVIEW, PdmRefs.scope(scope.id), scope.editor) }
        write { revisions.transition(first.toRevisionId, LifecycleState.RELEASED, PdmRefs.scope(scope.id), scope.editor) }
        val next = data.revision(scope, PdmRefs.ref(PdmRefs.PART, first.entityId))
        eco.items = listOf(first.copy(fromRevisionId = first.toRevisionId, toRevisionId = next.id), item(PdmRefs.BOM))
        val targets = listOf("pdm_scope", "fixture_bom", "core_revision", "fixture_part", "core_revision")

        lateinit var id: String
        val submitted = capture.capture { id = submit() }
        assertThat(locks(submitted)).describedAs(submitted.toString()).isEqualTo(targets)
        assertLockedBeforeUpdate(submitted)

        listOf(scope.approver, scope.approver2).forEach { approver ->
            val decided = capture.capture { scope.version = facade.decide(id, ApprovalDecision.APPROVE, null, approver, scope.version).scopeVersion }
            assertThat(locks(decided)).describedAs(decided.toString()).isEqualTo(targets + listOf("core_approval_request", "core_approval_step"))
            assertLockedBeforeUpdate(decided)
        }
        assertThat(revisions.findAll(eco.items.map { it.toRevisionId }).values.map { it.lifecycleState }).containsOnly(LifecycleState.RELEASED)
    }

    private fun locks(sql: SqlCaptureResult) = sql.statements.filter { it.isForUpdate }.map { lock -> LOCKED_TABLES.single { lock.touches(it) } }

    /** 개정 잠금은 ID 순으로 한 번에 하고, 개정 변경은 모든 잠금 뒤에만 한다. */
    private fun assertLockedBeforeUpdate(sql: SqlCaptureResult) {
        val statements = sql.statements
        statements.filter { it.isForUpdate && it.touches("core_revision") }
            .forEach { assertThat(it.sql!!.lowercase()).containsPattern("order by \\w+\\.id\\s+for update").doesNotContain(" join ") }
        val lastLock = statements.indexOfLast { it.isForUpdate }
        val firstUpdate = statements.indexOfFirst { it.isUpdate && it.touches("core_revision") }
        if (firstUpdate >= 0) assertThat(firstUpdate).isGreaterThan(lastLock)
    }

    private fun snapshot(approvalId: String): List<Any?> = data.inTx {
        val approval = approvals.get(approvalId, scope.editor).approval
        listOf(
            access.requireRead(scope.id, scope.editor).version, approval.status, approval.currentSeq,
            approval.steps.map { step -> step.status.also { check(it in ApprovalStepStatus.entries) } },
            audit.list(PdmRefs.scope(scope.id)).size, revisions.findAll(eco.items.map { it.toRevisionId }).mapValues { it.value.lifecycleState },
        )
    }

    private fun states() = revisions.findAll(eco.items.map { it.toRevisionId }).values.map { it.lifecycleState }

    /** 멤버 변경 방어와 무관하게, 이미 그 역할이 된 상태를 직접 만든다. */
    private fun setRole(role: PdmRole) =
        assertThat(jdbc.update("update pdm_scope_member set member_role = ? where scope_id = ? and user_id = ?", role.name, scope.id, scope.editor.userId)).isEqualTo(1)

    private fun write(block: () -> Unit) {
        scope.version = data.inTx {
            access.lockForWrite(scope.id, scope.editor, scope.version) {}
            block()
            access.finishWrite(scope.id)
        }
    }

    private fun submit(): String {
        lateinit var id: String
        write {
            coordinator.lock(scope.id, eco.items)
            coordinator.requireValid(scope.id, eco.items, LifecycleState.IN_WORK)
            val approvers = listOf(scope.approver.userId, scope.approver2.userId)
            id = engine.submit(SubmitApprovalCommand(PdmRefs.ref(PdmRefs.ECO, UUID.randomUUID().toString()), PdmRefs.scope(scope.id), "ECO-1", approvers, scope.editor)).id
        }
        return id
    }

    private fun item(type: String): ReleaseItem {
        val id = UUID.randomUUID().toString()
        tables.single { it.entityType == type }.insert(id)
        return ReleaseItem(type, id, null, data.revision(scope, PdmRefs.ref(type, id)).id)
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }

    private companion object {
        val LOCKED_TABLES = listOf("pdm_scope", "fixture_bom", "fixture_part", "core_revision", "core_approval_request", "core_approval_step")
    }
}
