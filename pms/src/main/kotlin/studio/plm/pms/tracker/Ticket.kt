package studio.plm.pms.tracker

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import studio.plm.core.common.PlmException
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.UserWorkRow
import studio.plm.pms.api.ProjectCount
import java.time.LocalDate

enum class TicketKind { ISSUE, RISK }

enum class TicketSeverity { LOW, MEDIUM, HIGH }

/**
 * 이슈·리스크 공통 상태.
 *
 * 허용 전이: OPEN→IN_PROGRESS, OPEN→RESOLVED, IN_PROGRESS→RESOLVED, RESOLVED→CLOSED, RESOLVED→OPEN.
 * 그 밖의 상태 점프(예: OPEN→CLOSED, CLOSED→어디든)는 409 INVALID_TRANSITION이다.
 */
enum class TicketStatus {
    OPEN,
    IN_PROGRESS,
    RESOLVED,
    CLOSED,
    ;

    fun canMoveTo(target: TicketStatus): Boolean = when (this) {
        OPEN -> target == IN_PROGRESS || target == RESOLVED
        IN_PROGRESS -> target == RESOLVED
        RESOLVED -> target == CLOSED || target == OPEN
        CLOSED -> false
    }

    /** 허용되지 않은 상태 점프는 409다. 같은 상태는 변경 없음으로 본다. */
    fun requireMoveTo(target: TicketStatus) {
        if (target != this && !canMoveTo(target)) {
            throw PlmException.invalidTransition("$name 상태의 티켓은 ${target.name} 상태로 바꿀 수 없습니다.")
        }
    }

    companion object {
        /** 미해결 상태. 차단 판정과 담당자 참조 검사에 쓴다. */
        val UNRESOLVED: List<TicketStatus> = listOf(OPEN, IN_PROGRESS)
    }
}

/**
 * 이슈(ISSUE)와 리스크(RISK) 공통 티켓. kind는 등록 후 바꿀 수 없다.
 *
 * RISK만 probability·impact(각 1~5)를 갖고 점수는 곱이다. ISSUE는 둘 다 null이어야 한다.
 */
@Entity
@Table(name = "pms_ticket")
class Ticket(
    @Column(name = "project_id", nullable = false, length = 36, updatable = false)
    val projectId: String,
    @Column(name = "gate_id", length = 36)
    var gateId: String?,
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "kind", nullable = false, length = 16, updatable = false)
    val kind: TicketKind,
    @Column(name = "title", nullable = false, length = 200)
    var title: String,
    @Column(name = "description", length = 2000)
    var description: String?,
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String,
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "severity", nullable = false, length = 16)
    var severity: TicketSeverity,
    @Column(name = "probability")
    var probability: Int?,
    @Column(name = "impact")
    var impact: Int?,
    @Column(name = "due_date")
    var dueDate: LocalDate?,
    @Column(name = "blocking", nullable = false)
    var blocking: Boolean,
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "status", nullable = false, length = 24)
    var status: TicketStatus = TicketStatus.OPEN,
) : VersionedEntity() {

    val score: Int? get() = if (kind == TicketKind.RISK) probability?.let { p -> impact?.let { i -> p * i } } else null
}

interface TicketRepository : JpaRepository<Ticket, String> {
    fun findByIdAndProjectId(id: String, projectId: String): Ticket?

    fun findAllByProjectIdOrderByCreatedAtAscIdAsc(projectId: String): List<Ticket>

    fun findAllByProjectIdAndBlockingTrueAndStatusInOrderByCreatedAtAscIdAsc(
        projectId: String,
        statuses: Collection<TicketStatus>,
    ): List<Ticket>

    /** 프로젝트별 차단 티켓 수. 티켓 본문은 읽지 않는다. */
    @Query(
        """
        select new studio.plm.pms.api.ProjectCount(t.projectId, count(t.id)) from Ticket t
        where t.projectId in :projectIds and t.blocking = true and t.status in :statuses
        group by t.projectId
        """,
    )
    fun countBlocking(projectIds: Collection<String>, statuses: Collection<TicketStatus>): List<ProjectCount>

    fun existsByProjectIdAndOwnerIdAndStatusIn(
        projectId: String,
        ownerId: String,
        statuses: Collection<TicketStatus>,
    ): Boolean

    /** 진행 중인 프로젝트에서 [ownerId]가 맡은 티켓. */
    @Query(
        """
        select count(t) from Ticket t, Project p
        where t.projectId = p.id and t.ownerId = :ownerId and t.status in :statuses
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE
        """,
    )
    fun countOwned(ownerId: String, statuses: Collection<TicketStatus>): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(t.id, p.id, t.title, p.code) from Ticket t, Project p
        where t.projectId = p.id and t.ownerId = :ownerId and t.status in :statuses
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE
        order by p.code, t.title, t.id
        """,
    )
    fun findOwned(ownerId: String, statuses: Collection<TicketStatus>, limit: Limit): List<UserWorkRow>
}
