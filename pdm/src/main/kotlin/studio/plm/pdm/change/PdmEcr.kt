package studio.plm.pdm.change

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.UserWorkRow
import studio.plm.pdm.api.EcrStatus

/** ECR 마스터. 번호는 범위 안에서 유일하고 승인 뒤 ECO 한 건만 연결한다. */
@Entity
@Table(name = "pdm_ecr")
class PdmEcr(
    @Column(name = "scope_id", nullable = false, length = 36, updatable = false)
    val scopeId: String,
    @Column(name = "number", nullable = false, length = 64, updatable = false)
    val number: String,
    title: String,
    reason: String,
    ownerId: String,
) : VersionedEntity() {
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String = ownerId
        internal set

    @Column(name = "title", nullable = false, length = 255)
    var title: String = title
        internal set

    @Column(name = "reason", nullable = false, length = 1000)
    var reason: String = reason
        internal set

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "status", nullable = false, length = 16)
    var status: EcrStatus = EcrStatus.DRAFT
        internal set

    @Column(name = "draft_revision", nullable = false)
    var draftRevision: Int = 1
        internal set

    @Column(name = "last_approval_id", length = 36)
    var lastApprovalId: String? = null
        internal set

    @Column(name = "eco_id", length = 36)
    var ecoId: String? = null
        internal set
}

/** ECR이 고정한 발행 개정. */
@Entity
@Table(name = "pdm_ecr_item")
class PdmEcrItem(
    @Column(name = "ecr_id", nullable = false, length = 36, updatable = false)
    val ecrId: String,
    @Column(name = "sort_no", nullable = false)
    val sortNo: Int,
    @Column(name = "entity_type", nullable = false, length = 64, updatable = false)
    val entityType: String,
    @Column(name = "entity_id", nullable = false, length = 64, updatable = false)
    val entityId: String,
    @Column(name = "revision_id", nullable = false, length = 36, updatable = false)
    val revisionId: String,
) : VersionedEntity()

interface PdmEcrRepository : JpaRepository<PdmEcr, String> {
    fun findByIdAndScopeId(id: String, scopeId: String): PdmEcr?
    fun findAllByEcoIdIn(ecoIds: Collection<String>): List<PdmEcr>
    fun findAllByScopeIdOrderByNumberAsc(scopeId: String): List<PdmEcr>
    fun existsByScopeIdAndNumber(scopeId: String, number: String): Boolean
    fun existsByScopeIdAndOwnerIdAndStatus(scopeId: String, ownerId: String, status: EcrStatus): Boolean

    fun countByOwnerIdAndStatusIn(ownerId: String, statuses: Collection<EcrStatus>): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(e.id, e.scopeId, concat(e.number, ' ', e.title), s.code)
        from PdmEcr e, PdmScope s
        where s.id = e.scopeId and e.ownerId = :ownerId and e.status in :statuses
        order by e.number, s.code, e.id
        """,
    )
    fun findOwned(ownerId: String, statuses: Collection<EcrStatus>, limit: Limit): List<UserWorkRow>

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select e from PdmEcr e where e.id = :id and e.scopeId = :scopeId")
    fun findByIdAndScopeIdForUpdate(id: String, scopeId: String): PdmEcr?
}

interface PdmEcrItemRepository : JpaRepository<PdmEcrItem, String> {
    fun findAllByEcrIdOrderBySortNoAscIdAsc(ecrId: String): List<PdmEcrItem>
    fun findAllByEcrIdInOrderBySortNoAscIdAsc(ecrIds: Collection<String>): List<PdmEcrItem>
}
