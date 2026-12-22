package studio.plm.pms.delivery

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.jdbc.AutoConfigureTestDatabase
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.ContextConfiguration
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.ApprovalStepStatus
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pms.PmsTestConfiguration
import studio.plm.pms.api.ApprovalResponse
import studio.plm.pms.api.BlockerItem
import studio.plm.pms.api.DeliverableStatus
import studio.plm.pms.api.DeliverableStatus.APPROVED
import studio.plm.pms.api.DeliverableStatus.DRAFT
import studio.plm.pms.api.DeliverableStatus.REJECTED
import studio.plm.pms.api.EvidenceItem
import studio.plm.pms.api.GateStage
import studio.plm.pms.api.GateStatus
import studio.plm.pms.api.GateView
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.ProjectWriteResponse
import studio.plm.pms.api.QualityRead
import studio.plm.pms.api.fake.EnablePmsPortFakes
import studio.plm.pms.api.fake.FakeGateAccess
import studio.plm.pms.api.fake.FakeProject
import studio.plm.pms.api.fake.FakeProjectAccess
import studio.plm.pms.tracker.TicketCreateRequest
import studio.plm.pms.tracker.TicketKind
import studio.plm.pms.tracker.TicketSeverity
import studio.plm.pms.tracker.TicketStatus
import studio.plm.pms.tracker.TicketWriteService
import java.time.LocalDate
import java.util.UUID

/**
 * W3 산출물 서비스 슬라이스. W2 미병합 워크트리에서도 단독 실행되도록 Flyway 대신 테스트 로컬
 * Hibernate 스키마(create-drop)를 쓰고 W2 포트(ProjectAccess·GateAccess)는 W1 fake를 쓴다.
 */
@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
@ContextConfiguration(classes = [PmsTestConfiguration::class])
@ActiveProfiles("test")
@org.springframework.test.context.TestPropertySource(
    properties = [
        "spring.flyway.enabled=false",
        "spring.jpa.hibernate.ddl-auto=create-drop",
    ],
)
@EnablePmsPortFakes
@Import(
    PmsRevisionScheme::class,
    DeliverableApprovalHandler::class,
    DeliverableWriteService::class,
    DeliverableQueryService::class,
    QualityReadService::class,
    TicketWriteService::class,
)
class DeliverableServiceTest(
    @Autowired private val projects: ProjectAccess,
    @Autowired private val gates: studio.plm.pms.api.GateAccess,
    @Autowired private val writes: DeliverableWriteService,
    @Autowired private val queries: DeliverableQueryService,
    @Autowired private val deliverables: DeliverableRepository,
    @Autowired private val revisions: RevisionService,
    @Autowired private val engine: ApprovalEngine,
    @Autowired private val users: UserService,
    @Autowired private val quality: QualityRead,
    @Autowired private val ticketWrites: TicketWriteService,
) {
    private lateinit var projectId: String
    private lateinit var gateId: String
    private lateinit var pm: Actor
    private lateinit var engineer: Actor
    private lateinit var qa: Actor
    private lateinit var director: Actor
    private lateinit var viewer: Actor

    @BeforeEach
    fun setUp() {
        (projects as FakeProjectAccess).clear()
        (gates as FakeGateAccess).clear()
        pm = actor("w3-pm")
        engineer = actor("w3-engineer")
        qa = actor("w3-qa")
        director = actor("w3-director")
        viewer = actor("w3-viewer")
        projectId = UUID.randomUUID().toString()
        gateId = UUID.randomUUID().toString()
        projects.put(
            FakeProject(
                id = projectId,
                ownerId = pm.userId,
                members = mapOf(
                    pm.userId to ProjectRole.PM,
                    engineer.userId to ProjectRole.MEMBER,
                    qa.userId to ProjectRole.APPROVER,
                    director.userId to ProjectRole.APPROVER,
                    viewer.userId to ProjectRole.VIEWER,
                ),
                version = 1L,
                startDate = LocalDate.of(2026, 12, 1),
                endDate = LocalDate.of(2027, 6, 30),
            ),
        )
        gates.put(GateView(gateId, projectId, 1, GateStage.PLAN, GateStatus.OPEN, LocalDate.of(2027, 1, 22), null))
    }

    /** 계획 사례: 중간 승인 시 릴리스 금지. */
    @Test
    fun `중간 단계 승인은 리비전을 릴리스하지 않고 최종 승인에서만 릴리스한다`() {
        val deliverable = createDeliverable(1L)
        var version = deliverable.projectVersion
        val revision = createRevision(version, deliverable.result.id)
        version = revision.projectVersion
        assertThat(revision.result.revNo).isEqualTo(1)
        assertThat(revision.result.status).isEqualTo(DRAFT)

        val submitted = write { submit(version, deliverable.result.id, revision.result.id, listOf(qa.userId, director.userId)) }
        assertThat(submitted.result.status).isEqualTo(ApprovalStatus.PENDING)
        assertThat(submitted.result.currentSeq).isEqualTo(1)
        assertThat(submitted.result.steps.map { it.status }).containsExactly(ApprovalStepStatus.PENDING, ApprovalStepStatus.WAITING)
        assertThat(submitted.result.subjectRef).isEqualTo(PmsRefs.deliverable(deliverable.result.id, revision.result.id))
        assertThat(submitted.result.subjectTitle).isEqualTo("요구사항서 v1")
        assertThat(deliverableRow(deliverable.result.id).activeRequestId).isEqualTo(submitted.result.id)
        assertThat(revisions.find(revision.result.id)!!.lifecycleState).isEqualTo(LifecycleState.IN_REVIEW)

        val middle = engine.decide(submitted.result.id, PmsRefs.scope(projectId), ApprovalDecision.APPROVE, qa, null)
        assertThat(middle.status).isEqualTo(ApprovalStatus.PENDING)
        assertThat(middle.currentSeq).isEqualTo(2)
        // 중간 승인에서는 RELEASED가 되지 않는다.
        assertThat(revisions.find(revision.result.id)!!.lifecycleState).isEqualTo(LifecycleState.IN_REVIEW)
        assertThat(revisions.find(revision.result.id)!!.toResponse().status).isEqualTo(DeliverableStatus.IN_REVIEW)
        assertThat(deliverableRow(deliverable.result.id).activeRequestId).isEqualTo(submitted.result.id)

        val done = engine.decide(submitted.result.id, PmsRefs.scope(projectId), ApprovalDecision.APPROVE, director, "확인")
        assertThat(done.status).isEqualTo(ApprovalStatus.APPROVED)
        val released = revisions.find(revision.result.id)!!
        assertThat(released.lifecycleState).isEqualTo(LifecycleState.RELEASED)
        assertThat(released.toResponse().status).isEqualTo(APPROVED)
        assertThat(deliverableRow(deliverable.result.id).activeRequestId).isNull()
    }

    /** 계획 사례: 새 개정 후 이전 리비전·메타 보존. */
    @Test
    fun `새 개정은 이전 리비전과 파일 메타를 보존한다`() {
        val deliverable = createDeliverable(1L)
        var version = deliverable.projectVersion
        val first = write {
            writes.createRevision(
                projectId,
                deliverable.result.id,
                version,
                RevisionCreateRequest(
                    note = "최초 작성",
                    fileName = "요구사항서_v1.pdf",
                    sizeBytes = 248320L,
                    sha256 = "a".repeat(64),
                    mimeType = "application/pdf",
                    storageKey = "plm/req-v1.pdf",
                ),
                engineer,
            )
        }
        version = first.projectVersion
        val submitted = write { submit(version, deliverable.result.id, first.result.id, listOf(qa.userId)) }
        version = submitted.projectVersion
        engine.decide(submitted.result.id, PmsRefs.scope(projectId), ApprovalDecision.APPROVE, qa, null)
        val released = revisions.find(first.result.id)!!
        assertThat(released.toResponse().status).isEqualTo(APPROVED)
        val before = released.toResponse()

        val second = createRevision(version, deliverable.result.id, sha = "b".repeat(64), fileName = "요구사항서_v2.pdf")
        assertThat(second.result.revNo).isEqualTo(2)
        assertThat(second.result.status).isEqualTo(DRAFT)
        assertThat(second.result.fileName).isEqualTo("요구사항서_v2.pdf")
        assertThat(second.result.sha256).isEqualTo("b".repeat(64))
        assertThat(deliverableRow(deliverable.result.id).currentRevisionId).isEqualTo(second.result.id)

        // 이전 리비전과 파일 메타·작성 정보가 그대로 남는다.
        assertThat(revisions.find(first.result.id)!!.toResponse()).isEqualTo(before)
        val history = revisions.history(PmsRefs.deliverable(deliverable.result.id)).map { it.toResponse() }
        assertThat(history.map { it.revNo }).containsExactly(2, 1)
        assertThat(history.map { it.status }).containsExactly(DRAFT, APPROVED)
        assertThat(history[1]).isEqualTo(before)

        // 최신 DRAFT에서도 새 개정이 허용된다.
        val third = createRevision(second.projectVersion, deliverable.result.id, sha = "c".repeat(64), fileName = "요구사항서_v3.pdf")
        assertThat(third.result.revNo).isEqualTo(3)
        // 결재 중인 최신 리비전에서는 새 개정을 금지한다.
        val submittedAgain = write { submit(third.projectVersion, deliverable.result.id, third.result.id, listOf(qa.userId)) }
        assertThatThrownBy { createRevision(submittedAgain.projectVersion, deliverable.result.id) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.INVALID_TRANSITION) }
    }

    @Test
    fun `반려와 회수는 리비전을 되돌리고 activeRequestId를 끊는다`() {
        val deliverable = createDeliverable(1L)
        var version = deliverable.projectVersion
        val first = createRevision(version, deliverable.result.id)
        version = first.projectVersion
        val submitted = write { submit(version, deliverable.result.id, first.result.id, listOf(qa.userId, director.userId)) }
        version = submitted.projectVersion
        engine.decide(submitted.result.id, PmsRefs.scope(projectId), ApprovalDecision.APPROVE, qa, null)

        val rejected = engine.decide(submitted.result.id, PmsRefs.scope(projectId), ApprovalDecision.REJECT, director, "근거 부족")
        assertThat(rejected.status).isEqualTo(ApprovalStatus.REJECTED)
        assertThat(rejected.steps.map { it.status }).containsExactly(ApprovalStepStatus.APPROVED, ApprovalStepStatus.REJECTED)
        assertThat(revisions.find(first.result.id)!!.lifecycleState).isEqualTo(LifecycleState.REJECTED)
        assertThat(revisions.find(first.result.id)!!.toResponse().status).isEqualTo(REJECTED)
        assertThat(deliverableRow(deliverable.result.id).activeRequestId).isNull()

        // 반려 후 새 개정 v2를 만들고 다시 상신한 뒤 상신자가 회수한다.
        val second = createRevision(version, deliverable.result.id, sha = "b".repeat(64), fileName = "요구사항서_v2.pdf")
        version = second.projectVersion
        assertThat(second.result.revNo).isEqualTo(2)
        val resubmitted = write { submit(version, deliverable.result.id, second.result.id, listOf(qa.userId)) }
        val withdrawn = engine.decide(resubmitted.result.id, PmsRefs.scope(projectId), ApprovalDecision.WITHDRAW, engineer, null)
        assertThat(withdrawn.status).isEqualTo(ApprovalStatus.WITHDRAWN)
        assertThat(withdrawn.steps.map { it.status }).containsOnly(ApprovalStepStatus.CANCELLED)
        assertThat(revisions.find(second.result.id)!!.lifecycleState).isEqualTo(LifecycleState.IN_WORK)
        assertThat(revisions.find(second.result.id)!!.toResponse().status).isEqualTo(DRAFT)
        assertThat(deliverableRow(deliverable.result.id).activeRequestId).isNull()
        assertThat(revisions.history(PmsRefs.deliverable(deliverable.result.id)).map { it.lifecycleState })
            .containsExactly(LifecycleState.IN_WORK, LifecycleState.REJECTED)

        // 회수 후에도 같은 리비전을 새 요청으로 다시 상신할 수 있다.
        val again = write { submit(resubmitted.projectVersion, deliverable.result.id, second.result.id, listOf(qa.userId)) }
        assertThat(again.result.id).isNotEqualTo(resubmitted.result.id)
        assertThat(again.result.status).isEqualTo(ApprovalStatus.PENDING)
    }

    @Test
    fun `부적격 결재자는 400과 무변경으로 거부한다`() {
        val deliverable = createDeliverable(1L)
        var version = deliverable.projectVersion
        val revision = createRevision(version, deliverable.result.id)
        version = revision.projectVersion

        assertApproverRejected(deliverable.result.id, revision.result.id, version, listOf(viewer.userId), ViolationCode.APPROVER_NOT_ELIGIBLE, viewer.userId)
        assertApproverRejected(deliverable.result.id, revision.result.id, version, listOf("missing-user"), ViolationCode.APPROVER_NOT_ELIGIBLE, "missing-user")
        assertApproverRejected(deliverable.result.id, revision.result.id, version, listOf(engineer.userId), ViolationCode.SELF_APPROVAL, engineer.userId)
        assertApproverRejected(
            deliverable.result.id,
            revision.result.id,
            version,
            listOf(qa.userId, qa.userId),
            ViolationCode.DUPLICATE_APPROVER,
            qa.userId,
        )
        assertThatThrownBy {
            writes.submitRevision(projectId, deliverable.result.id, revision.result.id, version, SubmitRequest(emptyList()), engineer)
        }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(it.violations.single().code).isEqualTo(ViolationCode.OUT_OF_RANGE)
            assertThat(it.violations.single().field).isEqualTo("approverIds")
        }
        assertThat((projects as FakeProjectAccess).get(projectId).version).isEqualTo(version)
        assertThat(revisions.find(revision.result.id)!!.lifecycleState).isEqualTo(LifecycleState.IN_WORK)
        assertThat(deliverableRow(deliverable.result.id).activeRequestId).isNull()

        // 적격 결재자는 통과한다.
        val ok = write { submit(version, deliverable.result.id, revision.result.id, listOf(qa.userId)) }
        assertThat(ok.result.status).isEqualTo(ApprovalStatus.PENDING)
        assertThat(ok.projectVersion).isEqualTo(version + 1)
    }

    @Test
    fun `개방되지 않은 게이트에서는 생성 변경 개정 상신을 거부한다`() {
        val deliverable = createDeliverable(1L)
        val revision = createRevision(deliverable.projectVersion, deliverable.result.id)

        listOf(GateStatus.LOCKED, GateStatus.IN_REVIEW, GateStatus.PASSED).forEach { status ->
            (gates as FakeGateAccess).put(GateView(gateId, projectId, 1, GateStage.PLAN, status, LocalDate.of(2027, 1, 22), null))
            val version = (projects as FakeProjectAccess).get(projectId).version
            assertThatThrownBy { writes.create(projectId, version, DeliverableCreateRequest(gateId, "새 산출물", engineer.userId, true), pm) }
                .hasCode(ErrorCode.INVALID_TRANSITION)
            assertThatThrownBy {
                writes.update(projectId, deliverable.result.id, version, DeliverablePatch(title = "바꾼 제목", titleSet = true), pm)
            }.hasCode(ErrorCode.INVALID_TRANSITION)
            assertThatThrownBy { writes.createRevision(projectId, deliverable.result.id, version, revisionRequest(), engineer) }
                .hasCode(ErrorCode.INVALID_TRANSITION)
            assertThatThrownBy {
                writes.submitRevision(projectId, deliverable.result.id, revision.result.id, version, SubmitRequest(listOf(qa.userId)), engineer)
            }.hasCode(ErrorCode.INVALID_TRANSITION)
            assertThat((projects as FakeProjectAccess).get(projectId).version).isEqualTo(version)
        }
    }

    @Test
    fun `산출물 권한과 소유자 규칙을 지킨다`() {
        val version = 1L
        // MEMBER는 산출물을 만들 수 없다.
        assertThatThrownBy { writes.create(projectId, version, DeliverableCreateRequest(gateId, "요구사항서", engineer.userId, true), engineer) }
            .hasCode(ErrorCode.FORBIDDEN)
        // 소유자는 PM 또는 MEMBER 멤버여야 한다.
        listOf(viewer.userId, "not-a-member").forEach { owner ->
            assertThatThrownBy { writes.create(projectId, version, DeliverableCreateRequest(gateId, "요구사항서", owner, true), pm) }
                .isInstanceOfSatisfying(PlmException::class.java) {
                    assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT)
                    assertThat(it.violations.single().field).isEqualTo("ownerId")
                }
        }
        val deliverable = createDeliverable(version)
        // 소유 MEMBER는 자기 산출물을 개정할 수 있지만 남의 산출물은 안 된다.
        val other = writes.create(projectId, deliverable.projectVersion, DeliverableCreateRequest(gateId, "검토서", pm.userId, false), pm)
        assertThatThrownBy { writes.createRevision(projectId, other.result.id, other.projectVersion, revisionRequest(), engineer) }
            .hasCode(ErrorCode.FORBIDDEN)
        // APPROVER는 PM도 소유자도 아니므로 개정·상신할 수 없다.
        val revision = createRevision(other.projectVersion, deliverable.result.id)
        assertThatThrownBy { writes.submitRevision(projectId, deliverable.result.id, revision.result.id, revision.projectVersion, SubmitRequest(listOf(qa.userId)), qa) }
            .hasCode(ErrorCode.FORBIDDEN)
    }

    /** 결재가 이미 진행 중인 리비전을 다시 상신하면 상태 전이 오류보다 APPROVAL_PENDING이 우선한다. */
    @Test
    fun `결재 중인 최신 리비전을 다시 상신하면 APPROVAL_PENDING이다`() {
        val deliverable = createDeliverable(1L)
        val revision = createRevision(deliverable.projectVersion, deliverable.result.id)
        val submitted = write { submit(revision.projectVersion, deliverable.result.id, revision.result.id, listOf(qa.userId)) }

        assertThatThrownBy {
            writes.submitRevision(
                projectId,
                deliverable.result.id,
                revision.result.id,
                submitted.projectVersion,
                SubmitRequest(listOf(qa.userId)),
                engineer,
            )
        }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(ErrorCode.APPROVAL_PENDING)
        }
        assertThat((projects as FakeProjectAccess).get(projectId).version).isEqualTo(submitted.projectVersion)
        assertThat(revisions.find(revision.result.id)!!.lifecycleState).isEqualTo(LifecycleState.IN_REVIEW)
        assertThat(deliverableRow(deliverable.result.id).activeRequestId).isEqualTo(submitted.result.id)
    }

    /** 확인 순서: 하위 소속(404) → 행위 권한(403) → 버전(409 STALE_VERSION) → 상태(409 INVALID_TRANSITION). */
    @Test
    fun `쓰기 확인 순서는 하위 소속 404 권한 403 버전 409다`() {
        val deliverable = createDeliverable(1L)
        val currentVersion = deliverable.projectVersion
        val revision = createRevision(currentVersion, deliverable.result.id)
        val version = revision.projectVersion

        // VIEWER + stale If-Match → 403 (FakeProjectAccess는 authorize를 버전 비교 전에 실행한다)
        assertThatThrownBy {
            writes.update(projectId, deliverable.result.id, version + 10, DeliverablePatch(title = "x", titleSet = true), viewer)
        }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy {
            writes.create(projectId, version + 10, DeliverableCreateRequest(gateId, "새 산출물", engineer.userId, true), viewer)
        }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy {
            writes.createRevision(projectId, deliverable.result.id, version + 10, revisionRequest(), viewer)
        }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy {
            writes.submitRevision(projectId, deliverable.result.id, revision.result.id, version + 10, SubmitRequest(listOf(qa.userId)), viewer)
        }.hasCode(ErrorCode.FORBIDDEN)

        // 타 프로젝트 deliverableId + stale If-Match → 404
        val otherProjectId = UUID.randomUUID().toString()
        (projects as FakeProjectAccess).put(
            FakeProject(
                id = otherProjectId,
                ownerId = pm.userId,
                members = mapOf(pm.userId to ProjectRole.PM),
                version = 1L,
            ),
        )
        val otherDeliverable = deliverables.saveAndFlush(
            Deliverable(
                projectId = otherProjectId,
                gateId = UUID.randomUUID().toString(),
                title = "타 프로젝트 산출물",
                ownerId = pm.userId,
                required = true,
            ),
        )
        assertThatThrownBy {
            writes.update(projectId, otherDeliverable.id, version + 10, DeliverablePatch(title = "x", titleSet = true), pm)
        }.hasCode(ErrorCode.NOT_FOUND)
        assertThatThrownBy {
            writes.createRevision(projectId, otherDeliverable.id, version + 10, revisionRequest(), engineer)
        }.hasCode(ErrorCode.NOT_FOUND)
        assertThatThrownBy {
            writes.submitRevision(projectId, otherDeliverable.id, revision.result.id, version + 10, SubmitRequest(listOf(qa.userId)), engineer)
        }.hasCode(ErrorCode.NOT_FOUND)

        // 권한 있는 PM이라도 버전이 다르면 409 STALE_VERSION
        assertThatThrownBy {
            writes.update(projectId, deliverable.result.id, version + 10, DeliverablePatch(title = "x", titleSet = true), pm)
        }.hasCode(ErrorCode.STALE_VERSION)

        // CANCELLED 프로젝트에서 VIEWER + 최신 If-Match → 403 (409 INVALID_TRANSITION 아님)
        val cancelledId = UUID.randomUUID().toString()
        val cancelledGateId = UUID.randomUUID().toString()
        (projects as FakeProjectAccess).put(
            FakeProject(
                id = cancelledId,
                ownerId = pm.userId,
                members = mapOf(
                    pm.userId to ProjectRole.PM,
                    viewer.userId to ProjectRole.VIEWER,
                    engineer.userId to ProjectRole.MEMBER,
                    qa.userId to ProjectRole.APPROVER,
                ),
                status = studio.plm.pms.api.ProjectStatus.CANCELLED,
                version = 1L,
            ),
        )
        (gates as FakeGateAccess).put(GateView(cancelledGateId, cancelledId, 1, GateStage.PLAN, GateStatus.OPEN, LocalDate.of(2027, 1, 22), null))
        val cancelledDeliverable = deliverables.saveAndFlush(
            Deliverable(
                projectId = cancelledId,
                gateId = cancelledGateId,
                title = "취소 프로젝트 산출물",
                ownerId = engineer.userId,
                required = true,
            ),
        )
        assertThatThrownBy {
            writes.create(cancelledId, 1L, DeliverableCreateRequest(cancelledGateId, "새 산출물", engineer.userId, true), viewer)
        }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy {
            writes.update(cancelledId, cancelledDeliverable.id, 1L, DeliverablePatch(title = "x", titleSet = true), viewer)
        }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy {
            writes.createRevision(cancelledId, cancelledDeliverable.id, 1L, revisionRequest(), viewer)
        }.hasCode(ErrorCode.FORBIDDEN)
    }

    /** QualityRead 구현이 W3 저장소와 core 리비전 읽기만으로 게이트 근거·차단·담당 참조를 제공한다. */
    @Test
    fun `QualityRead는 근거 대기 산출물과 차단 티켓을 읽는다`() {
        val required = createDeliverable(1L)
        var version = required.projectVersion
        val optional = writes.create(projectId, version, DeliverableCreateRequest(gateId, "검토서", engineer.userId, false), pm)
        version = optional.projectVersion
        val revision = createRevision(version, required.result.id)
        version = revision.projectVersion

        assertThat(quality.evidence(projectId, gateId)).containsExactly(
            EvidenceItem(required.result.id, "요구사항서", revision.result.id, DRAFT),
        )
        assertThat(quality.pendingDeliverables(projectId, gateId)).isEmpty()
        assertThat(quality.blockers(projectId, gateId)).isEmpty()
        assertThat(quality.hasAssignments(projectId, engineer.userId)).isTrue()
        assertThat(quality.hasAssignments(projectId, viewer.userId)).isFalse()

        val submitted = write { submit(version, required.result.id, revision.result.id, listOf(qa.userId)) }
        assertThat(quality.pendingDeliverables(projectId, gateId))
            .containsExactly(studio.plm.pms.api.PendingDeliverable(required.result.id, "요구사항서", submitted.result.id))

        // 게이트 차단 티켓과 프로젝트 공통 차단 티켓만 blockers에 포함된다.
        val gateIssue = ticketWrites.create(
            projectId,
            submitted.projectVersion,
            TicketCreateRequest(TicketKind.ISSUE, "모터 발열", null, qa.userId, gateId, TicketSeverity.HIGH, true, LocalDate.of(2027, 1, 5)),
            pm,
        )
        val commonIssue = ticketWrites.create(
            projectId,
            gateIssue.projectVersion,
            TicketCreateRequest(TicketKind.ISSUE, "공통 이슈", null, qa.userId, null, TicketSeverity.MEDIUM, true, LocalDate.of(2027, 1, 6)),
            pm,
        )
        val risk = ticketWrites.create(
            projectId,
            commonIssue.projectVersion,
            TicketCreateRequest(TicketKind.RISK, "공급 지연", null, qa.userId, gateId, TicketSeverity.LOW, false, LocalDate.of(2027, 1, 7), 4, 3),
            pm,
        )
        assertThat(quality.blockers(projectId, gateId)).containsExactlyInAnyOrder(
            BlockerItem(gateIssue.result.id, "모터 발열", gateId),
            BlockerItem(commonIssue.result.id, "공통 이슈", null),
        )
        assertThat(quality.blockingCount(setOf(projectId, "other"))).containsExactlyEntriesOf(mapOf(projectId to 2))
        assertThat(quality.hasAssignments(projectId, qa.userId)).isTrue()

        // 최종 승인 후 근거 상태는 APPROVED, 대기 목록은 비고, 미해결 티켓은 담당 참조로 남는다.
        engine.decide(submitted.result.id, PmsRefs.scope(projectId), ApprovalDecision.APPROVE, qa, null)
        assertThat(quality.evidence(projectId, gateId).single().status).isEqualTo(APPROVED)
        assertThat(quality.pendingDeliverables(projectId, gateId)).isEmpty()
        assertThat(risk.result.score).isEqualTo(12)
    }

    private fun createDeliverable(version: Long, title: String = "요구사항서", ownerId: String = engineer.userId) =
        write { writes.create(projectId, version, DeliverableCreateRequest(gateId, title, ownerId, true), pm) }

    private fun createRevision(
        version: Long,
        deliverableId: String,
        sha: String = "a".repeat(64),
        fileName: String = "요구사항서_v1.pdf",
    ) = write { writes.createRevision(projectId, deliverableId, version, revisionRequest(sha, fileName), engineer) }

    private fun revisionRequest(sha: String = "a".repeat(64), fileName: String = "요구사항서_v1.pdf") =
        RevisionCreateRequest(note = "초안", fileName = fileName, sizeBytes = 1024L, sha256 = sha)

    private fun submit(version: Long, deliverableId: String, revisionId: String, approvers: List<String>): ProjectWriteResponse<ApprovalResponse> =
        writes.submitRevision(projectId, deliverableId, revisionId, version, SubmitRequest(approvers), engineer)

    private fun deliverableRow(id: String): Deliverable = deliverables.findByIdAndProjectId(id, projectId)!!

    private fun assertApproverRejected(
        deliverableId: String,
        revisionId: String,
        version: Long,
        approvers: List<String>,
        code: ViolationCode,
        entityId: String,
    ) {
        assertThatThrownBy { writes.submitRevision(projectId, deliverableId, revisionId, version, SubmitRequest(approvers), engineer) }
            .isInstanceOfSatisfying(PlmException::class.java) { e ->
                assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
                assertThat(e.violations.map { it.field }).containsOnly("approverIds")
                assertThat(e.violations).anySatisfy { violation ->
                    assertThat(violation.code).isEqualTo(code)
                    assertThat(violation.entityId).isEqualTo(entityId)
                }
            }
        assertThat((projects as FakeProjectAccess).get(projectId).version).isEqualTo(version)
        assertThat(revisions.find(revisionId)!!.lifecycleState).isEqualTo(LifecycleState.IN_WORK)
        assertThat(deliverableRow(deliverableId).activeRequestId).isNull()
    }

    private fun actor(login: String): Actor {
        users.findActiveActor(login)?.let { return it }
        users.create(login, "테스트 $login")
        return requireNotNull(users.findActiveActor(login))
    }

    private fun <T> write(block: () -> T): T = requireNotNull(block())

    private fun org.assertj.core.api.AbstractThrowableAssert<*, *>.hasCode(code: ErrorCode) =
        isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
}
