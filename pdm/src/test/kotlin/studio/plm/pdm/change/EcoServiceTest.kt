package studio.plm.pdm.change

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.autoconfigure.jackson.JacksonAutoConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.ApprovalCommandFacade
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalDecisionResult
import studio.plm.core.approval.ApprovalQueryService
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.ApprovalStepStatus
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.pdm.PdmJpaTest
import studio.plm.pdm.PdmTestData
import studio.plm.pdm.TestScope
import studio.plm.pdm.api.BomDiffEntry
import studio.plm.pdm.api.EcoCreate
import studio.plm.pdm.api.EcoItemInput
import studio.plm.pdm.api.EcoPut
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.EcoSubmit
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.LockedPdmScope
import studio.plm.pdm.api.PartUsagePaths
import studio.plm.pdm.api.PdmBomImpactSource
import studio.plm.pdm.api.PdmMembershipGuard
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import studio.plm.pdm.api.fake.FakeReleaseTarget
import studio.plm.pdm.shared.PdmReleaseCoordinator
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** ECO 서비스·결재 콜백을 실제 H2와 동결 포트 대역(PART/BOM/DOCUMENT)으로 확인한다. */
@PdmJpaTest
@Import(
    EcoService::class, EcoViews::class, EcoApprovalSubject::class, EcoReferenceReader::class,
    EcnReferenceReader::class, EcoMembershipGuard::class, EcoServiceTest.Fakes::class,
    EcoImpactService::class, EcoImpactEvidenceService::class, JacksonAutoConfiguration::class,
)
class EcoServiceTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val service: EcoService,
    @Autowired private val facade: ApprovalCommandFacade,
    @Autowired private val approvals: ApprovalQueryService,
    @Autowired private val revisions: RevisionService,
    @Autowired private val audit: AuditLogService,
    @Autowired private val capture: SqlCountCapture,
    @Autowired private val partTarget: FakeReleaseTarget,
    @Autowired private val bomTarget: FakeReleaseTarget,
    @Autowired private val documentTarget: FakeReleaseTarget,
    @Autowired private val coordinator: PdmReleaseCoordinator,
    @Autowired private val ecoReader: EcoReferenceReader,
    @Autowired private val ecnReader: EcnReferenceReader,
    @Autowired private val guard: PdmMembershipGuard,
) {
    class Fakes {
        @Bean fun partTarget() = FakeReleaseTarget(PdmRefs.PART)
        @Bean fun bomTarget() = FakeReleaseTarget(PdmRefs.BOM)
        @Bean fun documentTarget() = FakeReleaseTarget(PdmRefs.DOCUMENT)

        /** 영향 계산은 plm-app의 통합 테스트가 다룬다. 여기서는 언제나 영향이 없다. */
        @Bean fun impactSource() = object : PdmBomImpactSource {
            override fun usagesOfReleased(scopeId: String, items: List<ReleaseItem>) = emptyMap<String, PartUsagePaths>()
            override fun lineChanges(items: List<ReleaseItem>) = emptyMap<String, List<BomDiffEntry>>()
        }
    }

    private lateinit var scope: TestScope

    @BeforeEach
    fun setUp() {
        partTarget.clear()
        bomTarget.clear()
        documentTarget.clear()
        scope = data.scope()
    }

    @Test
    fun `ECO-01 상신하면 전체 대상이 IN_REVIEW로 동결되고 편집과 재상신을 거부한다`() {
        val part = target(partTarget)
        val doc = target(documentTarget)
        val eco = createEco("ECO-01")
        val saved = putEco(eco.id, listOf(input(part), input(doc)))
        assertThat(saved.status).isEqualTo(EcoStatus.DRAFT)
        assertThat(saved.items.map { it.to.state }).containsOnly(LifecycleState.IN_WORK)

        val submitted = submit(eco.id, listOf(scope.approver.userId, scope.approver2.userId))
        assertThat(submitted.status).isEqualTo(EcoStatus.IN_REVIEW)
        assertThat(submitted.lastApprovalId).isNotNull()
        assertThat(submitted.items.map { it.to.state }).containsOnly(LifecycleState.IN_REVIEW)
        assertThat(states(part, doc)).containsOnly(LifecycleState.IN_REVIEW)
        assertThat(approvals.get(submitted.lastApprovalId!!, scope.editor).approval.status).isEqualTo(ApprovalStatus.PENDING)

        val version = scope.version
        assertCode(ErrorCode.INVALID_TRANSITION) {
            service.put(scope.id, eco.id, scope.editor, version, EcoPut("바꿈", null, listOf(input(part))))
        }
        assertCode(ErrorCode.INVALID_TRANSITION) {
            service.submit(scope.id, eco.id, scope.editor, version, EcoSubmit(listOf(scope.approver.userId)))
        }
        assertThat(version).isEqualTo(scope.version)
        assertThat(states(part, doc)).containsOnly(LifecycleState.IN_REVIEW)
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.IN_REVIEW)
    }

    @Test
    fun `ECO-02 반려와 회수는 DRAFT와 IN_WORK로 돌리고 다시 편집 상신할 수 있다`() {
        val part = target(partTarget)
        val eco = createEco("ECO-02")
        putEco(eco.id, listOf(input(part)))
        val firstApproval = submit(eco.id, listOf(scope.approver.userId)).lastApprovalId!!
        val versionBefore = scope.version
        assertCode(ErrorCode.INVALID_INPUT) { facade.decide(firstApproval, ApprovalDecision.REJECT, null, scope.approver, versionBefore) }
        assertThat(scope.version).isEqualTo(versionBefore)

        decide(firstApproval, ApprovalDecision.REJECT, scope.approver, "설계 미흡")
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.DRAFT)
        assertThat(states(part)).containsOnly(LifecycleState.IN_WORK)
        val edited = putEco(eco.id, listOf(input(part)), title = "반려 후 수정")
        assertThat(edited.title).isEqualTo("반려 후 수정")

        val secondApproval = submit(eco.id, listOf(scope.approver.userId)).lastApprovalId!!
        assertThat(secondApproval).isNotEqualTo(firstApproval)
        val versionBeforeWithdraw = scope.version
        assertCode(ErrorCode.FORBIDDEN) { facade.decide(secondApproval, ApprovalDecision.WITHDRAW, null, scope.manager, versionBeforeWithdraw) }
        assertThat(scope.version).isEqualTo(versionBeforeWithdraw)
        decide(secondApproval, ApprovalDecision.WITHDRAW, scope.editor)
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.DRAFT)
        assertThat(states(part)).containsOnly(LifecycleState.IN_WORK)
        putEco(eco.id, listOf(input(part)), title = "회수 후 수정")
        val third = submit(eco.id, listOf(scope.approver.userId))
        assertThat(third.status).isEqualTo(EcoStatus.IN_REVIEW)
        assertThat(states(part)).containsOnly(LifecycleState.IN_REVIEW)
    }

    @Test
    fun `ECO-03 중간 승인은 릴리스하지 않는다`() {
        val part = target(partTarget)
        val bom = target(bomTarget)
        val eco = createEco("ECO-03")
        putEco(eco.id, listOf(input(part), input(bom)))
        val approvalId = submit(eco.id, listOf(scope.approver.userId, scope.approver2.userId)).lastApprovalId!!

        val intermediate = decide(approvalId, ApprovalDecision.APPROVE, scope.approver)
        assertThat(intermediate.approval.status).isEqualTo(ApprovalStatus.PENDING)
        assertThat(intermediate.approval.currentSeq).isEqualTo(2)
        assertThat(intermediate.approval.steps.map { it.status }).containsExactly(ApprovalStepStatus.APPROVED, ApprovalStepStatus.PENDING)
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.IN_REVIEW)
        assertThat(states(part, bom)).containsOnly(LifecycleState.IN_REVIEW)
        assertThat(service.listEcns(scope.id, scope.viewer).items).isEmpty()
    }

    @Test
    fun `ECO-04 최종 승인 때 전체를 릴리스하고 ECN을 한 건만 만든다`() {
        val part = target(partTarget)
        val bom = target(bomTarget)
        val doc = target(documentTarget)
        val eco = createEco("ECO-04")
        putEco(eco.id, listOf(input(doc), input(part), input(bom)))
        val approvalId = submit(eco.id, listOf(scope.approver.userId, scope.approver2.userId)).lastApprovalId!!
        decide(approvalId, ApprovalDecision.APPROVE, scope.approver)
        val finalDecision = decide(approvalId, ApprovalDecision.APPROVE, scope.approver2, "최종 승인")
        assertThat(finalDecision.approval.status).isEqualTo(ApprovalStatus.APPROVED)

        val done = service.get(scope.id, eco.id, scope.viewer).item
        assertThat(done.status).isEqualTo(EcoStatus.RELEASED)
        assertThat(done.ecnId).isNotNull()
        assertThat(done.items.map { it.to.state }).containsOnly(LifecycleState.RELEASED)
        assertThat(states(part, bom, doc)).containsOnly(LifecycleState.RELEASED)

        val ecns = service.listEcns(scope.id, scope.viewer).items
        assertThat(ecns).hasSize(1)
        val ecn = ecns.single()
        assertThat(ecn.number).isEqualTo("ECN-${eco.number}")
        assertThat(ecn.ecoId).isEqualTo(eco.id)
        assertThat(ecn.ecoNumber).isEqualTo(eco.number)
        assertThat(ecn.title).isEqualTo(eco.title)
        assertThat(ecn.issuedBy).isEqualTo(scope.approver2.userId)
        assertThat(ecn.items).hasSize(3)
        assertThat(ecn.items.map { it.to.state }).containsOnly(LifecycleState.RELEASED)
        assertThat(service.getEcn(scope.id, ecn.id, scope.viewer).item).isEqualTo(ecn)
        assertThat(ecnReader.find(ecn.id, null)?.scopeId).isEqualTo(scope.id)
        assertThat(ecnReader.find(ecn.id, null)?.revisionId).isNull()
        assertThat(ecoReader.find(eco.id, null)?.scopeId).isEqualTo(scope.id)
        assertThat(ecoReader.find(eco.id, null)?.displayName).contains(eco.number)
    }

    @Test
    fun `ECO-05 최종 승인이 실패하면 상태 감사 결재와 ECN이 모두 롤백된다`() {
        val part = target(partTarget)
        val doc = target(documentTarget)
        val eco = createEco("ECO-05")
        putEco(eco.id, listOf(input(part), input(doc)))
        val approvalId = submit(eco.id, listOf(scope.approver.userId, scope.approver2.userId)).lastApprovalId!!
        decide(approvalId, ApprovalDecision.APPROVE, scope.approver)

        documentTarget.violations += Violation(ViolationCode.COMPONENT_NOT_RELEASED, "하위 미발행", "items", doc.entityId)
        val versionBefore = scope.version
        val auditsBefore = audit.list(PdmRefs.scope(scope.id)).size
        val failed = assertThatThrownBy {
            facade.decide(approvalId, ApprovalDecision.APPROVE, null, scope.approver2, versionBefore)
        }.isInstanceOfSatisfying(PlmException::class.java) { error ->
            assertThat(error.code).isEqualTo(ErrorCode.RELEASE_BLOCKED)
            assertThat(error.violations.map { it.code }).contains(ViolationCode.COMPONENT_NOT_RELEASED)
        }
        assertThat(failed).isNotNull()

        assertThat(scope.version).isEqualTo(versionBefore)
        assertThat(revisions.findAll(listOf(part.toRevisionId, doc.toRevisionId)).values.map { it.lifecycleState })
            .containsOnly(LifecycleState.IN_REVIEW)
        val approval = approvals.get(approvalId, scope.editor).approval
        assertThat(approval.status).isEqualTo(ApprovalStatus.PENDING)
        assertThat(approval.currentSeq).isEqualTo(2)
        assertThat(approval.steps.map { it.status }).containsExactly(ApprovalStepStatus.APPROVED, ApprovalStepStatus.PENDING)
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.IN_REVIEW)
        assertThat(service.listEcns(scope.id, scope.viewer).items).isEmpty()
        assertThat(audit.list(PdmRefs.scope(scope.id))).hasSize(auditsBefore)

        documentTarget.violations.clear()
        decide(approvalId, ApprovalDecision.APPROVE, scope.approver2)
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.RELEASED)
        assertThat(service.listEcns(scope.id, scope.viewer).items).hasSize(1)
        assertThat(states(part, doc)).containsOnly(LifecycleState.RELEASED)
    }

    @Test
    fun `ECO-06 동시 최종 승인은 한 건만 성공하고 ECN은 하나다`() {
        val part = target(partTarget)
        val doc = target(documentTarget)
        val eco = createEco("ECO-06")
        putEco(eco.id, listOf(input(part), input(doc)))
        val approvalId = submit(eco.id, listOf(scope.approver.userId, scope.approver2.userId)).lastApprovalId!!
        decide(approvalId, ApprovalDecision.APPROVE, scope.approver)

        val version = scope.version
        val barrier = CyclicBarrier(2)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val futures = List(2) {
                pool.submit(Callable {
                    barrier.await(10, TimeUnit.SECONDS)
                    try {
                        facade.decide(approvalId, ApprovalDecision.APPROVE, null, scope.approver2, version)
                    } catch (error: Exception) {
                        error
                    }
                })
            }
            val results = futures.map { it.get(30, TimeUnit.SECONDS) }
            val succeeded = results.filterIsInstance<ApprovalDecisionResult>()
            val failed = results.filterIsInstance<Throwable>()
            assertThat(succeeded).hasSize(1)
            assertThat(failed).hasSize(1)
            assertThat((failed.single() as PlmException).code).isIn(ErrorCode.STALE_VERSION, ErrorCode.INVALID_TRANSITION)
            scope.version = succeeded.single().scopeVersion
        } finally {
            pool.shutdownNow()
        }
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.RELEASED)
        assertThat(service.listEcns(scope.id, scope.viewer).items).hasSize(1)
        assertThat(states(part, doc)).containsOnly(LifecycleState.RELEASED)

        assertCode(ErrorCode.INVALID_TRANSITION) { facade.decide(approvalId, ApprovalDecision.APPROVE, null, scope.approver2, scope.version) }
        assertThat(service.listEcns(scope.id, scope.viewer).items).hasSize(1)
    }

    @Test
    fun `ECO-07 자기결재 적격성 권한을 버전보다 먼저 확인하고 회수는 상신자만 한다`() {
        val part = target(partTarget)
        val eco = createEco("ECO-07")
        putEco(eco.id, listOf(input(part)))
        val version = scope.version

        assertViolation(ErrorCode.INVALID_INPUT, ViolationCode.SELF_APPROVAL) {
            service.submit(scope.id, eco.id, scope.editor, version, EcoSubmit(listOf(scope.editor.userId)))
        }
        assertViolation(ErrorCode.INVALID_INPUT, ViolationCode.APPROVER_NOT_ELIGIBLE) {
            service.submit(scope.id, eco.id, scope.editor, version, EcoSubmit(listOf(scope.viewer.userId)))
        }
        assertThat(scope.version).isEqualTo(version)
        assertThat(states(part)).containsOnly(LifecycleState.IN_WORK)
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.DRAFT)

        val approvalId = submit(eco.id, listOf(scope.approver.userId, scope.approver2.userId)).lastApprovalId!!
        listOf(scope.version - 1, scope.version).forEach { candidate ->
            assertCode(ErrorCode.FORBIDDEN) { facade.decide(approvalId, ApprovalDecision.APPROVE, null, scope.approver2, candidate) }
            assertCode(ErrorCode.FORBIDDEN) { facade.decide(approvalId, ApprovalDecision.REJECT, "사유", scope.approver2, candidate) }
            assertCode(ErrorCode.FORBIDDEN) { facade.decide(approvalId, ApprovalDecision.APPROVE, null, scope.viewer, candidate) }
        }
        assertCode(ErrorCode.STALE_VERSION) { facade.decide(approvalId, ApprovalDecision.APPROVE, null, scope.approver, scope.version - 1) }
        assertThat(service.get(scope.id, eco.id, scope.viewer).item.status).isEqualTo(EcoStatus.IN_REVIEW)
        assertThat(states(part)).containsOnly(LifecycleState.IN_REVIEW)
    }

    @Test
    fun `ECO-08 결재 진입 때의 잠금 순서가 계약과 같다`() {
        val part = target(partTarget)
        val bom = target(bomTarget)
        val eco = createEco("ECO-08")
        putEco(eco.id, listOf(input(bom), input(part)))

        lateinit var approvalId: String
        val submitSql = capture.capture {
            approvalId = submit(eco.id, listOf(scope.approver.userId)).lastApprovalId!!
        }
        assertLockOrder(submitSql, listOf("pdm_scope", "pdm_eco", "core_revision", "core_revision"))
        assertThat(submitSql.firstStatementPerTransaction().single().let { it.isForUpdate && it.touches("pdm_scope") }).isTrue()
        assertThat(submitSql.statements.filter { it.isForUpdate && it.touches("core_revision") }).allSatisfy { lock ->
            assertThat(lock.sql!!.lowercase()).containsPattern("order by \\w+\\.id\\s+for update")
        }

        val versionBefore = scope.version
        val decideSql = capture.capture {
            val result = facade.decide(approvalId, ApprovalDecision.APPROVE, null, scope.approver, versionBefore)
            scope.version = result.scopeVersion
        }
        assertLockOrder(
            decideSql,
            listOf("pdm_scope", "pdm_eco", "core_revision", "core_revision", "core_approval_request", "core_approval_step"),
        )
        assertThat(scope.version).isEqualTo(versionBefore + 1)
    }

    @Test
    fun `대상 개정이 최신이 아니거나 다른 범위이면 상신과 저장을 계약대로 막는다`() {
        val part = target(partTarget)
        val newer = data.revision(scope, PdmRefs.ref(PdmRefs.PART, part.entityId), RevisionChange.NEW_ITERATION)
        val eco = createEco("ECO-STALE")
        putEco(eco.id, listOf(input(part)))
        assertViolation(ErrorCode.RELEASE_BLOCKED, ViolationCode.REVISION_NOT_LATEST) {
            service.submit(scope.id, eco.id, scope.editor, scope.version, EcoSubmit(listOf(scope.approver.userId)))
        }
        assertThat(newer.id).isNotEqualTo(part.toRevisionId)
        assertThat(states(part)).containsOnly(LifecycleState.IN_WORK)

        assertViolation(ErrorCode.INVALID_INPUT, ViolationCode.DUPLICATE_VALUE) {
            service.put(scope.id, eco.id, scope.editor, scope.version, EcoPut("중복", null, listOf(input(part), input(part))))
        }
        val otherScope = data.scope()
        val foreign = target(partTarget, otherScope)
        assertCode(ErrorCode.NOT_FOUND) {
            service.put(scope.id, eco.id, scope.editor, scope.version, EcoPut("다른 범위", null, listOf(input(foreign))))
        }
        val missingRev = EcoItemInput(PdmRefs.PART, part.entityId, null, UUID.randomUUID().toString())
        val beforeMissing = service.get(scope.id, eco.id, scope.viewer)
        val auditsBeforeMissing = audit.list(PdmRefs.scope(scope.id)).size
        assertThatThrownBy {
            service.put(scope.id, eco.id, scope.editor, scope.version, EcoPut("없는 개정", null, listOf(missingRev)))
        }.isInstanceOfSatisfying(PlmException::class.java) { error ->
            assertThat(error.code).isEqualTo(ErrorCode.NOT_FOUND)
            assertThat(error.violations).isEmpty()
        }
        assertThat(service.get(scope.id, eco.id, scope.viewer)).isEqualTo(beforeMissing)
        assertThat(audit.list(PdmRefs.scope(scope.id))).hasSize(auditsBeforeMissing)
        assertThat(guard.blockers(scope.id, scope.editor.userId).map { it.code }).contains(ViolationCode.MEMBER_HAS_DRAFTS)
    }

    private fun createEco(number: String): EcoView {
        val reply = service.create(scope.id, scope.editor, scope.version, EcoCreate(number, "변경 제목", "변경 사유"))
        scope.version = reply.scopeVersion
        return reply.result
    }

    private fun putEco(ecoId: String, items: List<EcoItemInput>, title: String = "변경 제목"): EcoView {
        val reply = service.put(scope.id, ecoId, scope.editor, scope.version, EcoPut(title, "변경 사유", items))
        scope.version = reply.scopeVersion
        return reply.result
    }

    private fun submit(ecoId: String, approvers: List<String>): EcoView {
        val reply = service.submit(scope.id, ecoId, scope.editor, scope.version, EcoSubmit(approvers))
        scope.version = reply.scopeVersion
        return reply.result
    }

    private fun decide(approvalId: String, decision: ApprovalDecision, actor: studio.plm.core.user.Actor, comment: String? = null): ApprovalDecisionResult {
        val result = facade.decide(approvalId, decision, comment, actor, scope.version)
        scope.version = result.scopeVersion
        return result
    }

    private fun input(item: ReleaseItem) = EcoItemInput(item.entityType, item.entityId, item.fromRevisionId, item.toRevisionId)

    private fun target(fake: FakeReleaseTarget, targetScope: TestScope = scope): ReleaseItem {
        val id = UUID.randomUUID().toString()
        val revision = data.revision(targetScope, PdmRefs.ref(fake.entityType, id), RevisionChange.NEW_REVISION)
        fake.put(
            targetScope.id,
            ReleaseRevisionInfo(
                fake.entityType, id, "N-${id.take(6)}", "대상 이름", revision.id,
                revision.revisionLabel, revision.iteration, revision.lifecycleState,
            ),
        )
        return ReleaseItem(fake.entityType, id, null, revision.id)
    }

    private fun states(vararg items: ReleaseItem): List<LifecycleState> =
        data.inTx { revisions.findAll(items.map { it.toRevisionId }).values.map { it.lifecycleState } }

    private fun assertLockOrder(sql: studio.plm.core.testkit.SqlCaptureResult, expected: List<String>) {
        val locked = sql.statements.filter { it.isForUpdate }.map { statement ->
            LOCKED_TABLES.single { statement.touches(it) }
        }
        assertThat(locked).describedAs(sql.toString()).isEqualTo(expected)
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }

    private fun assertViolation(code: ErrorCode, violation: ViolationCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { error ->
            assertThat(error.code).isEqualTo(code)
            assertThat(error.violations.map { it.code }).contains(violation)
        }
    }

    private companion object {
        val LOCKED_TABLES = listOf("pdm_scope", "pdm_eco", "core_revision", "core_approval_request", "core_approval_step")
    }
}
