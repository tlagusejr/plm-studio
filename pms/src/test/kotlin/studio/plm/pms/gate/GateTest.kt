package studio.plm.pms.gate

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.jdbc.AutoConfigureTestDatabase
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.ContextConfiguration
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.approval.*
import studio.plm.core.common.*
import studio.plm.core.common.ViolationCode.*
import studio.plm.core.gate.*
import studio.plm.core.revision.*
import studio.plm.core.user.*
import studio.plm.pms.PmsTestConfiguration
import studio.plm.pms.api.*
import studio.plm.pms.api.fake.*
import studio.plm.pms.project.*
import java.time.LocalDate
import java.util.UUID

class FailureSwitch : GateVerificationHook, GatePassParticipant {
    var hook = false
    var participant = false
    override fun verify(context: GateContext) = if (hook) listOf(Violation(HOOK_VIOLATION, "검증 실패")) else emptyList()
    override fun participate(context: GatePassContext): GatePassContext {
        check(!participant)
        return context
    }
}

@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
@ContextConfiguration(classes = [PmsTestConfiguration::class])
@ActiveProfiles("test")
@EnablePmsPortFakes
@Import(ProjectService::class, ProjectAccessService::class, GateAccessService::class, GateRules::class, GateService::class, GatePdmTargetService::class,
    GateApprovalHandler::class, PmsDecisionHandler::class, FailureSwitch::class)
@Transactional(propagation = Propagation.NOT_SUPPORTED)
class GateTest @Autowired constructor(
    val users: UserService, val projects: ProjectService, val service: GateService,
    val quality: FakeQualityRead, val revisions: CoreRevisionRepository, val revisionService: RevisionService,
    val tx: TransactionTemplate, val facade: ApprovalCommandFacade, val baselines: BaselineQueryService,
    val evidence: EvidenceRepository, val failures: FailureSwitch, val requests: ApprovalRequestRepository,
) {
    private lateinit var pm: Actor
    private lateinit var qa: Actor
    private lateinit var id: String
    private lateinit var gate: String

    @BeforeEach
    fun setup() {
        fun actor() = users.findActiveActor(users.create(UUID.randomUUID().toString(), "사용자").login)!!
        pm = actor()
        qa = actor()
        val date = LocalDate.of(2027, 1, 1)
        id = projects.create(pm, ProjectCreate("P-" + UUID.randomUUID().toString().take(10), "test", date, date.plusDays(80),
            listOf(MemberInput(qa.userId, ProjectRole.APPROVER)))).id
        gate = service.list(id, pm).items.first().id
    }

    private fun submit(): String {
        val slot = UUID.randomUUID().toString()
        tx.executeWithoutResult {
            val rev = revisions.saveAndFlush(CoreRevision(PmsRefs.deliverable(slot), RevisionNumber("v1", 1), 1, pm.userId, null))
            revisionService.transition(rev.id, LifecycleState.IN_REVIEW, PmsRefs.scope(id), pm)
            revisionService.transition(rev.id, LifecycleState.RELEASED, PmsRefs.scope(id), qa)
            quality.evidence[gate] = listOf(EvidenceItem(slot, "근거", rev.id, DeliverableStatus.APPROVED))
        }
        return service.submit(id, gate, pm, 0, listOf(qa.userId)).result.id
    }

    @Test fun conditions() {
        assertThat(service.check(id, gate, pm).violations.single().code).isEqualTo(REQUIRED_DELIVERABLE_MISSING)
        quality.evidence[gate] = listOf(EvidenceItem("d", "근거", null, null))
        quality.pending[gate] = listOf(PendingDeliverable("d", "근거", "r"))
        quality.blockers[id] = listOf(BlockerItem("t", "차단", null))
        assertThat(service.check(id, gate, pm).violations.map { it.code }).containsExactlyInAnyOrder(
            DELIVERABLE_NOT_APPROVED, DELIVERABLE_APPROVAL_PENDING, BLOCKING_TICKET_OPEN)
        assertThat(service.check(id, service.list(id, pm).items.last().id, pm).violations.map { it.code }).contains(GATE_NOT_CURRENT)
    }

    @Test fun baselineMatchesSubmission() {
        val request = submit()
        val snapshot = evidence.findAllByRequestId(request).single()
        val result = facade.decide(request, ApprovalDecision.APPROVE, null, qa, 1)
        assertThat(result.scopeVersion).isEqualTo(2)
        val passed = service.list(id, pm).items.first()
        assertThat(baselines.find(passed.baselineId!!)!!.items).containsExactly(PmsRefs.deliverable(snapshot.deliverableId, snapshot.revisionId))
    }

    @Test fun failureRollsBack() {
        val request = submit()
        fun approve() = facade.decide(request, ApprovalDecision.APPROVE, null, qa, 1)
        fun unchanged() {
            assertThat(requests.findById(request).get().status).isEqualTo(ApprovalStatus.PENDING)
            assertThat(baselines.count(PmsRefs.scope(id))).isZero()
            assertThat(projects.detail(id, pm).projectVersion).isEqualTo(1)
            assertThat(service.list(id, pm).items.first().status).isEqualTo(GateStatus.IN_REVIEW)
        }
        try {
            failures.hook = true
            assertThat(assertThrows<PlmException> { approve() }.violations.single().code).isEqualTo(HOOK_VIOLATION)
            failures.hook = false
            unchanged()
            failures.participant = true
            assertThrows<IllegalStateException> { approve() }
            unchanged()
            failures.participant = false
            quality.evidence[gate] = emptyList()
            assertThat(assertThrows<PlmException> { approve() }.violations.map { it.code }).contains(EVIDENCE_CHANGED)
            unchanged()
        } finally {
            failures.hook = false
            failures.participant = false
        }
    }
}
