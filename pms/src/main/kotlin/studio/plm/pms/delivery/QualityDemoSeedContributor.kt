package studio.plm.pms.delivery

import jakarta.persistence.EntityManagerFactory
import org.springframework.core.annotation.Order
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.orm.jpa.SharedEntityManagerCreator
import org.springframework.stereotype.Component
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pms.api.DemoContributor
import studio.plm.pms.api.DemoFixtures
import studio.plm.pms.api.GateStage
import studio.plm.pms.api.GateStatus
import studio.plm.pms.tracker.TicketCreateRequest
import studio.plm.pms.tracker.TicketKind
import studio.plm.pms.tracker.TicketRepository
import studio.plm.pms.tracker.TicketSeverity
import studio.plm.pms.tracker.TicketWriteService
import java.time.LocalDate

/**
 * 품질 데모 시드(W3, @Order(30)). W2의 프로젝트·게이트 시드 뒤 같은 트랜잭션에서 실행된다.
 *
 * - NPD-001의 PLAN 게이트: 필수 '요구사항서' DRAFT v1(+파일 메타), 미해결 차단 이슈 1건, 4×3 리스크(점수 12) 1건.
 * - NPD-002: qa 결재 대기(IN_REVIEW) 산출물 1건.
 *
 * 모든 쓰기는 업무 서비스로 수행하고, 이미 있는 항목은 건너뛰어 재기동·재시드가 사용자 수정을 덮지 않는다.
 * 프로젝트·게이트 ID는 W2 엔티티를 컴파일 의존하지 않도록 코드·단계로만 JDBC 조회한다.
 */
@Component
@Order(30)
class QualityDemoSeedContributor(
    private val jdbc: JdbcClient,
    private val users: UserService,
    private val deliverables: DeliverableRepository,
    private val tickets: TicketRepository,
    private val deliverableWrites: DeliverableWriteService,
    private val ticketWrites: TicketWriteService,
    private val entityManagerFactory: EntityManagerFactory,
) : DemoContributor {

    override fun seed() {
        // 같은 트랜잭션에 참여한 W2 시드의 JPA 변경을 JDBC 조회 전에 확정한다.
        SharedEntityManagerCreator.createSharedEntityManager(entityManagerFactory).flush()
        seedMainProject()
        seedPendingProject()
    }

    private fun seedMainProject() {
        val project = findProject(DemoFixtures.PROJECT_MAIN) ?: return
        val pm = actorOf(project.ownerId) ?: return
        val gate = findGate(project.id, GateStage.PLAN.name) ?: return
        val engineer = users.findActiveActor(DemoFixtures.ENGINEER) ?: return
        var version = project.version

        // 카테고리 단위로 최초 한 번만 만든다. 사용자가 제목·상태를 고쳐도 재시드가 중복을 만들지 않는다.
        val existingDeliverables = deliverables.findAllByProjectIdAndGateIdOrderByCreatedAtAscIdAsc(project.id, gate.id)
        if (existingDeliverables.isEmpty()) {
            val created = deliverableWrites.create(
                project.id,
                version,
                DeliverableCreateRequest(gate.id, MAIN_DELIVERABLE_TITLE, engineer.userId, required = true),
                pm,
            )
            version = created.projectVersion
            val revision = deliverableWrites.createRevision(
                project.id,
                created.result.id,
                version,
                RevisionCreateRequest(
                    note = "최초 작성",
                    fileName = "요구사항서_v1.pdf",
                    sizeBytes = 248320L,
                    sha256 = MAIN_SHA256,
                ),
                engineer,
            )
            version = revision.projectVersion
        }

        val existingTickets = tickets.findAllByProjectIdOrderByCreatedAtAscIdAsc(project.id)
        if (existingTickets.none { it.kind == TicketKind.ISSUE }) {
            val created = ticketWrites.create(
                project.id,
                version,
                TicketCreateRequest(
                    kind = TicketKind.ISSUE,
                    title = MAIN_ISSUE_TITLE,
                    description = "연속 운전 시 90도 초과",
                    ownerId = engineer.userId,
                    gateId = gate.id,
                    severity = TicketSeverity.HIGH,
                    blocking = true,
                    dueDate = LocalDate.of(2027, 1, 5),
                ),
                pm,
            )
            version = created.projectVersion
        }
        if (existingTickets.none { it.kind == TicketKind.RISK }) {
            ticketWrites.create(
                project.id,
                version,
                TicketCreateRequest(
                    kind = TicketKind.RISK,
                    title = MAIN_RISK_TITLE,
                    description = "1차 협력사 납기 불확실",
                    ownerId = engineer.userId,
                    gateId = gate.id,
                    severity = TicketSeverity.HIGH,
                    blocking = false,
                    dueDate = LocalDate.of(2027, 1, 10),
                    probability = 4,
                    impact = 3,
                ),
                pm,
            )
        }
    }

    private fun seedPendingProject() {
        val project = findProject(DemoFixtures.PROJECT_PENDING) ?: return
        val pm = actorOf(project.ownerId) ?: return
        val existing = deliverables.findAllByProjectIdOrderByCreatedAtAscIdAsc(project.id)
        if (existing.isNotEmpty()) return
        val gate = findGate(project.id, GateStage.PLAN.name)?.takeIf { it.status == GateStatus.OPEN.name }
            ?: findOpenGate(project.id)
            ?: return
        val qa = users.findActiveActor(DemoFixtures.QA) ?: return
        var version = project.version

        val deliverable = deliverableWrites.create(
            project.id,
            version,
            DeliverableCreateRequest(gate.id, PENDING_DELIVERABLE_TITLE, pm.userId, required = true),
            pm,
        )
        version = deliverable.projectVersion
        val revision = deliverableWrites.createRevision(
            project.id,
            deliverable.result.id,
            version,
            RevisionCreateRequest(
                note = "초기 시안",
                fileName = "센서_사양서_v1.pdf",
                sizeBytes = 102400L,
                sha256 = PENDING_SHA256,
            ),
            pm,
        )
        version = revision.projectVersion
        deliverableWrites.submitRevision(
            project.id,
            deliverable.result.id,
            revision.result.id,
            version,
            SubmitRequest(listOf(qa.userId)),
            pm,
        )
    }

    private fun actorOf(userId: String): Actor? {
        val view = users.findViews(listOf(userId))[userId] ?: return null
        return users.findActiveActor(view.login)
    }

    private fun findProject(code: String): SeedProject? =
        jdbc.sql("select id, owner_id, version from pms_project where code = ?")
            .param(code)
            .query { rs, _ -> SeedProject(rs.getString(1), rs.getString(2), rs.getLong(3)) }
            .list()
            .firstOrNull()

    private fun findGate(projectId: String, stage: String): SeedGate? =
        jdbc.sql("select id, status from pms_gate where project_id = ? and stage = ?")
            .param(projectId)
            .param(stage)
            .query { rs, _ -> SeedGate(rs.getString(1), rs.getString(2)) }
            .list()
            .firstOrNull()

    private fun findOpenGate(projectId: String): SeedGate? =
        jdbc.sql("select id, status from pms_gate where project_id = ? and status = 'OPEN' order by seq")
            .param(projectId)
            .query { rs, _ -> SeedGate(rs.getString(1), rs.getString(2)) }
            .list()
            .firstOrNull()

    private data class SeedProject(val id: String, val ownerId: String, val version: Long)

    private data class SeedGate(val id: String, val status: String)

    private companion object {
        const val MAIN_DELIVERABLE_TITLE = "요구사항서"
        const val MAIN_ISSUE_TITLE = "모터 발열"
        const val MAIN_RISK_TITLE = "모터 공급 지연"
        const val PENDING_DELIVERABLE_TITLE = "센서 사양서"
        const val MAIN_SHA256 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
        const val PENDING_SHA256 = "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752"
    }
}
