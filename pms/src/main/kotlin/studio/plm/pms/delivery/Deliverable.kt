package studio.plm.pms.delivery

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Table
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.UserWorkRow

/**
 * 게이트 산출물 슬롯. 최신 개정은 `current_revision_id`, 대기 결재는 `active_request_id`로 가리킨다.
 *
 * 슬롯 메타(제목·소유자·필수 여부)만 이 엔티티가 바꾸고, 리비전·파일 메타는 항상 core의 RevisionService가 만든다.
 */
@Entity
@Table(name = "pms_deliverable")
class Deliverable(
    @Column(name = "project_id", nullable = false, length = 36, updatable = false)
    val projectId: String,
    @Column(name = "gate_id", nullable = false, length = 36, updatable = false)
    val gateId: String,
    @Column(name = "title", nullable = false, length = 200)
    var title: String,
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String,
    @Column(name = "required", nullable = false)
    var required: Boolean,
    @Column(name = "current_revision_id", length = 36)
    var currentRevisionId: String? = null,
    @Column(name = "active_request_id", length = 36)
    var activeRequestId: String? = null,
) : VersionedEntity()

interface DeliverableRepository : JpaRepository<Deliverable, String> {
    fun findByIdAndProjectId(id: String, projectId: String): Deliverable?

    fun findAllByProjectIdOrderByCreatedAtAscIdAsc(projectId: String): List<Deliverable>

    fun findAllByProjectIdAndGateIdOrderByCreatedAtAscIdAsc(projectId: String, gateId: String): List<Deliverable>

    fun findAllByProjectIdAndGateIdAndRequiredTrueOrderByCreatedAtAscIdAsc(projectId: String, gateId: String): List<Deliverable>

    /** 이 프로젝트에서 아직 통과하지 않은 게이트의 산출물 수. 통과한 게이트의 담당자는 바꿀 수 없는 기록이라 세지 않는다. */
    @Query(
        """
        select count(d) from Deliverable d
        where d.projectId = :projectId and d.ownerId = :ownerId
          and not exists (select 1 from Gate g where g.id = d.gateId and g.status = studio.plm.pms.api.GateStatus.PASSED)
        """,
    )
    fun countOpenOwnedInProject(projectId: String, ownerId: String): Long

    /** 진행 중인 프로젝트에서 아직 통과하지 않은 게이트의 산출물. */
    @Query(
        """
        select count(d) from Deliverable d, Gate g, Project p
        where d.projectId = p.id and d.gateId = g.id and d.ownerId = :ownerId
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE and g.status <> studio.plm.pms.api.GateStatus.PASSED
        """,
    )
    fun countOpenOwned(ownerId: String): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(d.id, p.id, d.title, p.code) from Deliverable d, Gate g, Project p
        where d.projectId = p.id and d.gateId = g.id and d.ownerId = :ownerId
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE and g.status <> studio.plm.pms.api.GateStatus.PASSED
        order by p.code, d.title, d.id
        """,
    )
    fun findOpenOwned(ownerId: String, limit: Limit): List<UserWorkRow>
}

/** 요청으로 받은 ID의 산출물. 정규 형식이 아니거나 다른 프로젝트의 산출물이면 404다. */
internal fun DeliverableRepository.requireInProject(projectId: String, deliverableId: String): Deliverable =
    EntityIds.findCanonical(deliverableId) { findByIdAndProjectId(it, projectId) }
        ?: throw PlmException.notFound("산출물을 찾을 수 없습니다.")
