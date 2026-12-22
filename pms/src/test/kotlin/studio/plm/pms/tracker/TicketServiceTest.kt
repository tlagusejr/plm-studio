package studio.plm.pms.tracker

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
import org.springframework.test.context.TestPropertySource
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pms.PmsTestConfiguration
import studio.plm.pms.api.GateAccess
import studio.plm.pms.api.GateStage
import studio.plm.pms.api.GateStatus
import studio.plm.pms.api.GateView
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.ProjectWriteResponse
import studio.plm.pms.api.fake.EnablePmsPortFakes
import studio.plm.pms.api.fake.FakeGateAccess
import studio.plm.pms.api.fake.FakeProject
import studio.plm.pms.api.fake.FakeProjectAccess
import java.time.LocalDate
import java.util.UUID

/**
 * W3 티켓 서비스 슬라이스. W2 미병합 워크트리에서도 단독 실행되도록 Flyway 대신 테스트 로컬
 * Hibernate 스키마(create-drop)를 쓰고 W2 포트(ProjectAccess·GateAccess)는 W1 fake를 쓴다.
 */
@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
@ContextConfiguration(classes = [PmsTestConfiguration::class])
@ActiveProfiles("test")
@TestPropertySource(
    properties = [
        "spring.flyway.enabled=false",
        "spring.jpa.hibernate.ddl-auto=create-drop",
    ],
)
@EnablePmsPortFakes
@Import(TicketWriteService::class, TicketQueryService::class)
class TicketServiceTest(
    @Autowired private val projects: ProjectAccess,
    @Autowired private val gates: GateAccess,
    @Autowired private val writes: TicketWriteService,
    @Autowired private val queries: TicketQueryService,
    @Autowired private val tickets: TicketRepository,
    @Autowired private val users: UserService,
) {
    private lateinit var projectId: String
    private lateinit var gateId: String
    private lateinit var passedGateId: String
    private lateinit var pm: Actor
    private lateinit var engineer: Actor
    private lateinit var qa: Actor
    private lateinit var viewer: Actor

    @BeforeEach
    fun setUp() {
        (projects as FakeProjectAccess).clear()
        (gates as FakeGateAccess).clear()
        pm = actor("pm")
        engineer = actor("engineer")
        qa = actor("qa")
        viewer = actor("viewer")
        projectId = UUID.randomUUID().toString()
        gateId = UUID.randomUUID().toString()
        passedGateId = UUID.randomUUID().toString()
        projects.put(
            FakeProject(
                id = projectId,
                ownerId = pm.userId,
                members = mapOf(
                    pm.userId to ProjectRole.PM,
                    engineer.userId to ProjectRole.MEMBER,
                    qa.userId to ProjectRole.APPROVER,
                    viewer.userId to ProjectRole.VIEWER,
                ),
                version = 1L,
                startDate = LocalDate.of(2026, 12, 1),
                endDate = LocalDate.of(2027, 6, 30),
            ),
        )
        gates.put(GateView(gateId, projectId, 1, GateStage.PLAN, GateStatus.OPEN, LocalDate.of(2027, 1, 22), null))
        gates.put(GateView(passedGateId, projectId, 2, GateStage.DESIGN, GateStatus.PASSED, LocalDate.of(2027, 3, 1), null))
    }

    /** 계획 사례: 티켓 상태 전이. */
    @Test
    fun `티켓 상태는 허용된 전이만 따르고 그 밖은 INVALID_TRANSITION이다`() {
        val created = createIssue(version = 1L, actor = "engineer", owner = engineer.userId)
        assertThat(created.result.status).isEqualTo(TicketStatus.OPEN)
        var version = created.projectVersion
        val id = created.result.id

        version = patch(id, version, actor = "engineer", body = mapOf("status" to "IN_PROGRESS")).projectVersion
        assertThat(row(id).status).isEqualTo(TicketStatus.IN_PROGRESS)
        version = patch(id, version, actor = "engineer", body = mapOf("status" to "RESOLVED")).projectVersion
        assertThat(row(id).status).isEqualTo(TicketStatus.RESOLVED)
        version = patch(id, version, actor = "engineer", body = mapOf("status" to "CLOSED")).projectVersion
        assertThat(row(id).status).isEqualTo(TicketStatus.CLOSED)

        // CLOSED는 종단 상태다.
        assertInvalidTransition { patch(id, version, actor = "engineer", body = mapOf("status" to "OPEN")) }
        assertInvalidTransition { patch(id, version, actor = "pm", body = mapOf("status" to "RESOLVED")) }
        assertInvalidTransition { patch(id, version, actor = "engineer", body = mapOf("status" to "OPEN")) }

        // OPEN→RESOLVED, RESOLVED→OPEN도 허용된다.
        val direct = createIssue(version, actor = "engineer", owner = engineer.userId)
        var directVersion = direct.projectVersion
        directVersion = patch(direct.result.id, directVersion, actor = "engineer", body = mapOf("status" to "RESOLVED")).projectVersion
        assertThat(row(direct.result.id).status).isEqualTo(TicketStatus.RESOLVED)
        directVersion = patch(direct.result.id, directVersion, actor = "engineer", body = mapOf("status" to "OPEN")).projectVersion
        assertThat(row(direct.result.id).status).isEqualTo(TicketStatus.OPEN)
        assertInvalidTransition { patch(direct.result.id, directVersion, actor = "engineer", body = mapOf("status" to "CLOSED")) }
        patch(direct.result.id, directVersion, actor = "engineer", body = mapOf("status" to "IN_PROGRESS"))
        assertInvalidTransition { patch(direct.result.id, directVersion + 1, actor = "pm", body = mapOf("status" to "OPEN")) }
        // 실패한 전이는 상태와 프로젝트 버전을 바꾸지 않는다.
        assertThat(row(direct.result.id).status).isEqualTo(TicketStatus.IN_PROGRESS)
        assertThat((projects as FakeProjectAccess).get(projectId).version).isEqualTo(directVersion + 1)
    }

    /** 계획 사례: RISK 점수와 ISSUE null 규칙. */
    @Test
    fun `RISK는 1에서 5 사이 확률과 영향의 곱 점수이고 ISSUE는 둘 다 null이어야 한다`() {
        val risk = write {
            writes.create(
                projectId,
                1L,
                TicketCreateRequest(
                    kind = TicketKind.RISK,
                    title = "모터 공급 지연",
                    description = "1차 협력사 납기 불확실",
                    ownerId = engineer.userId,
                    gateId = gateId,
                    severity = TicketSeverity.HIGH,
                    blocking = false,
                    dueDate = LocalDate.of(2027, 1, 10),
                    probability = 4,
                    impact = 3,
                ),
                pm,
            )
        }
        assertThat(risk.result.kind).isEqualTo(TicketKind.RISK)
        assertThat(risk.result.probability).isEqualTo(4)
        assertThat(risk.result.impact).isEqualTo(3)
        assertThat(risk.result.score).isEqualTo(12)

        val updated = patch(risk.result.id, risk.projectVersion, actor = "pm", body = mapOf("probability" to 5, "impact" to 2))
        assertThat(updated.result.probability).isEqualTo(5)
        assertThat(updated.result.impact).isEqualTo(2)
        assertThat(updated.result.score).isEqualTo(10)
        var version = updated.projectVersion

        // RISK 범위·필수 위반
        listOf(
            Triple<Int?, Int?, ViolationCode>(null, 3, ViolationCode.REQUIRED),
            Triple(4, null, ViolationCode.REQUIRED),
            Triple(0, 3, ViolationCode.OUT_OF_RANGE),
            Triple(6, 3, ViolationCode.OUT_OF_RANGE),
            Triple(4, 0, ViolationCode.OUT_OF_RANGE),
            Triple(4, 6, ViolationCode.OUT_OF_RANGE),
        ).forEach { (probability, impact, code) ->
            assertThatThrownBy { createRisk(version = version, probability = probability, impact = impact) }
                .isInstanceOfSatisfying(PlmException::class.java) { e ->
                    assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
                    assertThat(e.violations.map { it.code }).contains(code)
                }
        }
        // ISSUE는 probability/impact가 모두 null이어야 하고 점수는 null이다.
        val issue = createIssue(version = version, actor = "engineer", owner = engineer.userId)
        version = issue.projectVersion
        assertThat(issue.result.probability).isNull()
        assertThat(issue.result.impact).isNull()
        assertThat(issue.result.score).isNull()
        assertThatThrownBy { createIssue(version = version, actor = "pm", owner = engineer.userId, probability = 2, impact = null) }
            .isInstanceOfSatisfying(PlmException::class.java) { e ->
                assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
                assertThat(e.violations.map { it.field }).contains("probability")
                assertThat(e.violations.map { it.code }).contains(ViolationCode.INVALID_FORMAT)
            }
        assertThatThrownBy { createIssue(version = version, actor = "pm", owner = engineer.userId, probability = null, impact = 3) }
            .isInstanceOfSatisfying(PlmException::class.java) { e ->
                assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
                assertThat(e.violations.map { it.field }).contains("impact")
            }
        // PATCH에서도 같은 규칙을 다시 검증한다.
        assertThatThrownBy { patch(issue.result.id, version, actor = "engineer", body = mapOf("probability" to 1)) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT) }
        assertThatThrownBy { patch(risk.result.id, version, actor = "pm", body = mapOf("probability" to null)) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT) }
        // 종류(kind)는 PATCH로 바꿀 수 없다(무시된다).
        val ignored = patch(risk.result.id, version, actor = "pm", body = mapOf("kind" to "ISSUE", "title" to "새 제목"))
        assertThat(ignored.result.kind).isEqualTo(TicketKind.RISK)
        assertThat(ignored.result.title).isEqualTo("새 제목")
    }

    @Test
    fun `티켓 등록 수정 권한과 통과 게이트 연결 금지를 지킨다`() {
        // MEMBER는 자신 담당·blocking=false로만 등록한다.
        assertThatThrownBy { createIssue(1L, actor = "engineer", owner = engineer.userId, blocking = true) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.FORBIDDEN) }
        assertThatThrownBy { createIssue(1L, actor = "engineer", owner = qa.userId) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.FORBIDDEN) }
        assertThatThrownBy { createIssue(1L, actor = "qa", owner = qa.userId) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.FORBIDDEN) }
        assertThatThrownBy { createIssue(1L, actor = "viewer", owner = viewer.userId) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.FORBIDDEN) }

        // PM은 다른 담당자·차단 티켓을 만들 수 있다.
        val blocked = createIssue(1L, actor = "pm", owner = engineer.userId, blocking = true, title = "차단 이슈")
        var version = blocked.projectVersion
        assertThat(blocked.result.blocking).isTrue()
        assertThat(blocked.result.status).isEqualTo(TicketStatus.OPEN)
        assertThat(blocked.result.dueDate).isEqualTo(LocalDate.of(2027, 1, 5))

        // MEMBER는 본인 담당 티켓의 내용·상태만 바꾸고 담당자·blocking·연결 게이트는 PM만 바꾼다.
        version = patch(blocked.result.id, version, actor = "engineer", body = mapOf("title" to "모터 발열 상세")).projectVersion
        assertThat(row(blocked.result.id).title).isEqualTo("모터 발열 상세")
        listOf(
            mapOf("blocking" to false),
            mapOf("ownerId" to qa.userId),
            mapOf("gateId" to passedGateId),
            mapOf<String, Any?>("gateId" to null),
        ).forEach { body ->
            assertThatThrownBy { patch(blocked.result.id, version, actor = "engineer", body = body) }
                .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.FORBIDDEN) }
        }
        assertThat(row(blocked.result.id).gateId).isEqualTo(gateId)
        // PM은 담당자·blocking을 바꿀 수 있다.
        version = patch(blocked.result.id, version, actor = "pm", body = mapOf("ownerId" to qa.userId, "blocking" to false)).projectVersion
        assertThat(row(blocked.result.id).ownerId).isEqualTo(qa.userId)
        assertThat(row(blocked.result.id).blocking).isFalse()
        // 남의 담당 티켓은 수정할 수 없다.
        assertThatThrownBy { patch(blocked.result.id, version, actor = "engineer", body = mapOf("status" to "IN_PROGRESS")) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.FORBIDDEN) }
        // 담당자가 아닌 멤버·비멤버는 403이다.
        assertThatThrownBy { patch(blocked.result.id, version, actor = "viewer", body = mapOf("status" to "IN_PROGRESS")) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.FORBIDDEN) }

        // 다른 프로젝트의 티켓은 404이다.
        assertThatThrownBy { patch(blocked.result.id, version, actor = "pm", body = mapOf("title" to "x"), project = "other-project") }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.NOT_FOUND) }

        // 통과한 게이트에는 새로 연결할 수 없고, 다른 게이트로 옮기는 것도 막는다.
        assertThatThrownBy { createIssue(version, actor = "pm", owner = engineer.userId, gate = passedGateId) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.INVALID_TRANSITION) }
        assertThatThrownBy { patch(blocked.result.id, version, actor = "pm", body = mapOf("gateId" to passedGateId)) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.INVALID_TRANSITION) }
        // null 게이트(프로젝트 공통)와 일반 게이트는 허용된다.
        version = patch(blocked.result.id, version, actor = "pm", body = mapOf("gateId" to null)).projectVersion
        assertThat(row(blocked.result.id).gateId).isNull()
        version = patch(blocked.result.id, version, actor = "pm", body = mapOf("gateId" to gateId)).projectVersion
        assertThat(row(blocked.result.id).gateId).isEqualTo(gateId)

        // PM도 종료된 프로젝트는 쓸 수 없다.
        val archived = FakeProject(
            id = "archived-" + UUID.randomUUID(),
            ownerId = pm.userId,
            members = mapOf(pm.userId to ProjectRole.PM),
            status = studio.plm.pms.api.ProjectStatus.COMPLETED,
            version = 1L,
        )
        (projects as FakeProjectAccess).put(archived)
        assertThatThrownBy {
            writes.create(archived.id, 1L, TicketCreateRequest(TicketKind.ISSUE, "제목", null, pm.userId, null, TicketSeverity.LOW, false), pm)
        }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.INVALID_TRANSITION) }
    }

    @Test
    fun `티켓 목록은 kind status gateId blocking 필터를 적용한다`() {
        val issue = write {
            writes.create(projectId, 1L, TicketCreateRequest(TicketKind.ISSUE, "이슈", null, engineer.userId, gateId, TicketSeverity.HIGH, true, LocalDate.of(2027, 1, 5)), pm)
        }
        val risk = write {
            writes.create(
                projectId,
                issue.projectVersion,
                TicketCreateRequest(TicketKind.RISK, "리스크", null, engineer.userId, null, TicketSeverity.MEDIUM, false, LocalDate.of(2027, 1, 6), 4, 3),
                pm,
            )
        }
        val viewerActor = viewer
        assertThat(queries.list(projectId, null, null, null, null, viewerActor).items.map { it.id })
            .containsExactlyInAnyOrder(issue.result.id, risk.result.id)
        assertThat(queries.list(projectId, TicketKind.RISK, null, null, null, viewerActor).items.map { it.id }).containsExactly(risk.result.id)
        assertThat(queries.list(projectId, null, TicketStatus.OPEN, null, null, viewerActor).items).hasSize(2)
        assertThat(queries.list(projectId, null, null, gateId, null, viewerActor).items.map { it.id }).containsExactly(issue.result.id)
        assertThat(queries.list(projectId, null, null, null, true, viewerActor).items.map { it.id }).containsExactly(issue.result.id)
        assertThat(queries.list(projectId, null, null, null, false, viewerActor).items.map { it.id }).containsExactly(risk.result.id)
    }

    @Test
    fun `티켓 dueDate는 생략하면 null이고 PATCH null은 비우며 생략은 유지한다`() {
        val created = write {
            writes.create(
                projectId,
                1L,
                TicketCreateRequest(
                    kind = TicketKind.ISSUE,
                    title = "기한 없음",
                    description = null,
                    ownerId = engineer.userId,
                    gateId = gateId,
                    severity = TicketSeverity.LOW,
                    blocking = false,
                    dueDate = null,
                ),
                pm,
            )
        }
        assertThat(created.result.dueDate).isNull()
        assertThat(row(created.result.id).dueDate).isNull()
        var version = created.projectVersion

        val setDue = patch(created.result.id, version, actor = "pm", body = mapOf("dueDate" to "2027-02-01"))
        version = setDue.projectVersion
        assertThat(setDue.result.dueDate).isEqualTo(LocalDate.of(2027, 2, 1))
        assertThat(row(created.result.id).dueDate).isEqualTo(LocalDate.of(2027, 2, 1))

        // dueDate를 생략한 PATCH는 기존 기한을 유지한다.
        val kept = patch(created.result.id, version, actor = "pm", body = mapOf("title" to "기한 유지"))
        version = kept.projectVersion
        assertThat(kept.result.dueDate).isEqualTo(LocalDate.of(2027, 2, 1))

        // null은 기한을 비운다.
        val cleared = patch(created.result.id, version, actor = "pm", body = mapOf<String, Any?>("dueDate" to null))
        assertThat(cleared.result.dueDate).isNull()
        assertThat(row(created.result.id).dueDate).isNull()
    }

    @Test
    fun `쓰기 확인 순서는 하위 소속 404 권한 403 버전 409다`() {
        val ticket = createIssue(1L, actor = "engineer", owner = engineer.userId)
        val current = ticket.projectVersion

        // VIEWER + stale If-Match → 403 (FakeProjectAccess는 authorize를 버전 비교 전에 실행한다)
        assertThatThrownBy { patch(ticket.result.id, current + 10, actor = "viewer", body = mapOf("title" to "x")) }
            .hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy { createIssue(current + 10, actor = "viewer", owner = viewer.userId) }
            .hasCode(ErrorCode.FORBIDDEN)

        // 권한 있는 PM이라도 버전이 다르면 409 STALE_VERSION
        assertThatThrownBy { patch(ticket.result.id, current + 10, actor = "pm", body = mapOf("title" to "x")) }
            .hasCode(ErrorCode.STALE_VERSION)

        // 타 프로젝트 ticketId + stale If-Match → 404
        val otherProjectId = UUID.randomUUID().toString()
        val otherGateId = UUID.randomUUID().toString()
        (projects as FakeProjectAccess).put(
            FakeProject(
                id = otherProjectId,
                ownerId = pm.userId,
                members = mapOf(pm.userId to ProjectRole.PM),
                version = 1L,
            ),
        )
        (gates as FakeGateAccess).put(GateView(otherGateId, otherProjectId, 1, GateStage.PLAN, GateStatus.OPEN, LocalDate.of(2027, 1, 22), null))
        val otherTicket = write {
            writes.create(
                otherProjectId,
                1L,
                TicketCreateRequest(TicketKind.ISSUE, "타 프로젝트 티켓", null, pm.userId, otherGateId, TicketSeverity.LOW, false, LocalDate.of(2027, 1, 5)),
                pm,
            )
        }
        assertThatThrownBy { patch(otherTicket.result.id, current + 10, actor = "pm", body = mapOf("title" to "x")) }
            .hasCode(ErrorCode.NOT_FOUND)

        // PATCH의 타 프로젝트 gateId + 오래된 If-Match → authorize의 소속 검증(404)이 버전 비교보다 먼저
        assertThatThrownBy {
            patch(ticket.result.id, current + 10, actor = "pm", body = mapOf("gateId" to otherGateId))
        }.hasCode(ErrorCode.NOT_FOUND)
        assertThat(row(ticket.result.id).gateId).isEqualTo(gateId)
        // 이 프로젝트의 유효한 gateId + 오래된 If-Match → 409 STALE_VERSION
        val openGateForMove = UUID.randomUUID().toString()
        (gates as FakeGateAccess).put(GateView(openGateForMove, projectId, 2, GateStage.DESIGN, GateStatus.OPEN, LocalDate.of(2027, 3, 1), null))
        assertThatThrownBy {
            patch(ticket.result.id, current + 10, actor = "pm", body = mapOf("gateId" to openGateForMove))
        }.hasCode(ErrorCode.STALE_VERSION)
        // 같은 PATCH에서도 MEMBER의 gateId 변경은 유효한 게이트로 바꾸려 해도 403으로 유지된다.
        assertThatThrownBy {
            patch(ticket.result.id, current, actor = "engineer", body = mapOf("gateId" to openGateForMove))
        }.hasCode(ErrorCode.FORBIDDEN)
        assertThat(row(ticket.result.id).gateId).isEqualTo(gateId)

        // CANCELLED 프로젝트에서 VIEWER + 최신 If-Match → 403 (409 INVALID_TRANSITION 아님)
        val cancelledId = UUID.randomUUID().toString()
        (projects as FakeProjectAccess).put(
            FakeProject(
                id = cancelledId,
                ownerId = pm.userId,
                members = mapOf(
                    pm.userId to ProjectRole.PM,
                    viewer.userId to ProjectRole.VIEWER,
                    engineer.userId to ProjectRole.MEMBER,
                ),
                status = studio.plm.pms.api.ProjectStatus.CANCELLED,
                version = 1L,
            ),
        )
        val cancelledTicket = tickets.saveAndFlush(
            Ticket(
                projectId = cancelledId,
                gateId = null,
                kind = TicketKind.ISSUE,
                title = "취소 프로젝트 티켓",
                description = null,
                ownerId = engineer.userId,
                severity = TicketSeverity.LOW,
                probability = null,
                impact = null,
                dueDate = null,
                blocking = false,
                status = TicketStatus.OPEN,
            ),
        )
        assertThatThrownBy {
            writes.create(
                cancelledId,
                1L,
                TicketCreateRequest(TicketKind.ISSUE, "새 티켓", null, viewer.userId, null, TicketSeverity.LOW, false, null),
                viewer,
            )
        }.hasCode(ErrorCode.FORBIDDEN)
        assertThatThrownBy {
            writes.update(
                cancelledId,
                cancelledTicket.id,
                1L,
                TicketPatch.parse(mapper.valueToTree(mapOf("title" to "x"))),
                viewer,
            )
        }.hasCode(ErrorCode.FORBIDDEN)
    }

    @Test
    fun `RESOLVED 티켓 재오픈은 최종 담당자 멤버십과 통과 게이트를 다시 검증한다`() {
        // 담당자 탈퇴 후 상태만 재오픈하면 400, 같은 PATCH에서 활성 멤버로 재배정하면 성공한다.
        val ticket = createIssue(1L, actor = "engineer", owner = engineer.userId)
        var version = patch(ticket.result.id, ticket.projectVersion, actor = "engineer", body = mapOf("status" to "RESOLVED")).projectVersion
        val fake = projects as FakeProjectAccess
        val project = fake.get(projectId)
        fake.put(project.copy(members = project.members - engineer.userId))

        val denied = runCatching { patch(ticket.result.id, version, actor = "pm", body = mapOf("status" to "OPEN")) }.exceptionOrNull()
        assertThat(denied).isInstanceOfSatisfying(PlmException::class.java) { e ->
            assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(e.violations.single().field).isEqualTo("ownerId")
        }
        assertThat(row(ticket.result.id).status).isEqualTo(TicketStatus.RESOLVED)
        assertThat(fake.get(projectId).version).isEqualTo(version)

        val reassigned = patch(ticket.result.id, version, actor = "pm", body = mapOf("status" to "OPEN", "ownerId" to qa.userId))
        version = reassigned.projectVersion
        assertThat(reassigned.result.status).isEqualTo(TicketStatus.OPEN)
        assertThat(reassigned.result.ownerId).isEqualTo(qa.userId)

        // 이미 PASSED인 게이트에 연결된 RESOLVED 티켓은 재오픈할 수 없다.
        val second = createIssue(version, actor = "pm", owner = qa.userId)
        version = second.projectVersion
        version = patch(second.result.id, version, actor = "pm", body = mapOf("status" to "RESOLVED")).projectVersion
        (gates as FakeGateAccess).put(GateView(gateId, projectId, 1, GateStage.PLAN, GateStatus.PASSED, LocalDate.of(2027, 1, 22), null))
        assertThatThrownBy { patch(second.result.id, version, actor = "pm", body = mapOf("status" to "OPEN")) }
            .hasCode(ErrorCode.INVALID_TRANSITION)
        assertThat(row(second.result.id).status).isEqualTo(TicketStatus.RESOLVED)

        // 같은 PATCH에서 gateId를 null로 비우면 재오픈할 수 있다.
        val cleared = patch(second.result.id, version, actor = "pm", body = mapOf("status" to "OPEN", "gateId" to null))
        version = cleared.projectVersion
        assertThat(cleared.result.status).isEqualTo(TicketStatus.OPEN)
        assertThat(cleared.result.gateId).isNull()

        // 같은 PATCH에서 미통과 게이트로 옮기면 재오픈할 수 있다.
        (gates as FakeGateAccess).put(GateView(gateId, projectId, 1, GateStage.PLAN, GateStatus.OPEN, LocalDate.of(2027, 1, 22), null))
        val openGateId = UUID.randomUUID().toString()
        (gates as FakeGateAccess).put(GateView(openGateId, projectId, 2, GateStage.DESIGN, GateStatus.OPEN, LocalDate.of(2027, 3, 1), null))
        val third = createIssue(version, actor = "pm", owner = qa.userId)
        version = third.projectVersion
        version = patch(third.result.id, version, actor = "pm", body = mapOf("status" to "RESOLVED")).projectVersion
        (gates as FakeGateAccess).put(GateView(gateId, projectId, 1, GateStage.PLAN, GateStatus.PASSED, LocalDate.of(2027, 1, 22), null))
        assertThatThrownBy { patch(third.result.id, version, actor = "pm", body = mapOf("status" to "OPEN")) }
            .hasCode(ErrorCode.INVALID_TRANSITION)
        val moved = patch(third.result.id, version, actor = "pm", body = mapOf("status" to "OPEN", "gateId" to openGateId))
        assertThat(moved.result.status).isEqualTo(TicketStatus.OPEN)
        assertThat(moved.result.gateId).isEqualTo(openGateId)
    }

    private fun createIssue(
        version: Long,
        actor: String,
        owner: String,
        blocking: Boolean = false,
        title: String = "모터 발열",
        probability: Int? = null,
        impact: Int? = null,
        gate: String? = gateId,
    ): ProjectWriteResponse<TicketResponse> = write {
        writes.create(
            projectId,
            version,
            TicketCreateRequest(
                kind = TicketKind.ISSUE,
                title = title,
                description = "설명",
                ownerId = owner,
                gateId = gate,
                severity = TicketSeverity.HIGH,
                blocking = blocking,
                dueDate = LocalDate.of(2027, 1, 5),
                probability = probability,
                impact = impact,
            ),
            actor(actor),
        )
    }

    private fun createRisk(version: Long, probability: Int?, impact: Int?) = write {
        writes.create(
            projectId,
            version,
            TicketCreateRequest(
                kind = TicketKind.RISK,
                title = "공급 지연",
                description = null,
                ownerId = engineer.userId,
                gateId = gateId,
                severity = TicketSeverity.MEDIUM,
                blocking = false,
                dueDate = LocalDate.of(2027, 1, 10),
                probability = probability,
                impact = impact,
            ),
            pm,
        )
    }

    private fun patch(
        ticketId: String,
        version: Long,
        actor: String,
        body: Map<String, Any?>,
        project: String = projectId,
    ): ProjectWriteResponse<TicketResponse> = write {
        writes.update(project, ticketId, version, TicketPatch.parse(mapper.valueToTree(body)), actor(actor))
    }

    private fun row(id: String): Ticket = tickets.findByIdAndProjectId(id, projectId)!!

    private fun actor(login: String): Actor {
        users.findActiveActor(login)?.let { return it }
        users.create(login, "테스트 $login")
        return requireNotNull(users.findActiveActor(login))
    }

    private fun assertInvalidTransition(block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(ErrorCode.INVALID_TRANSITION)
        }
    }

    private fun <T> write(block: () -> T): T = requireNotNull(block())

    private fun org.assertj.core.api.AbstractThrowableAssert<*, *>.hasCode(code: ErrorCode) =
        isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }

    private companion object {
        val mapper = com.fasterxml.jackson.module.kotlin.jacksonObjectMapper()
    }
}
