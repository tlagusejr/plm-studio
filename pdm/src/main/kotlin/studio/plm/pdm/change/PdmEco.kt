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
import studio.plm.pdm.api.EcoStatus
import java.time.Instant

/** ECO 마스터. 번호는 범위 안에서 유일하고 상태는 DRAFT → IN_REVIEW → RELEASED만 쓴다. */
@Entity
@Table(name = "pdm_eco")
class PdmEco(
    @Column(name = "scope_id", nullable = false, length = 36, updatable = false)
    val scopeId: String,
    @Column(name = "number", nullable = false, length = 64, updatable = false)
    val number: String,
    title: String,
    reason: String?,
    ownerId: String,
) : VersionedEntity() {
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String = ownerId
        internal set

    @Column(name = "title", nullable = false, length = 255)
    var title: String = title
        internal set

    @Column(name = "reason", length = 1000)
    var reason: String? = reason
        internal set

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "status", nullable = false, length = 16)
    var status: EcoStatus = EcoStatus.DRAFT
        internal set

    @Column(name = "last_approval_id", length = 36)
    var lastApprovalId: String? = null
        internal set
}

/** ECO가 고정한 대상. A 영역 테이블이 아니라 core_revision만 FK로 참조한다. */
@Entity
@Table(name = "pdm_eco_item")
class PdmEcoItem(
    @Column(name = "eco_id", nullable = false, length = 36, updatable = false)
    val ecoId: String,
    @Column(name = "sort_no", nullable = false)
    val sortNo: Int,
    @Column(name = "entity_type", nullable = false, length = 64, updatable = false)
    val entityType: String,
    @Column(name = "entity_id", nullable = false, length = 64, updatable = false)
    val entityId: String,
    @Column(name = "from_revision_id", length = 36, updatable = false)
    val fromRevisionId: String?,
    @Column(name = "to_revision_id", nullable = false, length = 36, updatable = false)
    val toRevisionId: String,
) : VersionedEntity() {
    /** 발행 때 고정한 번호와 이름. 발행 전이거나 고정하기 전에 발행된 대상이면 null이다. */
    @Column(name = "released_number", length = 64)
    var releasedNumber: String? = null
        internal set

    @Column(name = "released_name", length = 255)
    var releasedName: String? = null
        internal set
}

/** ECO당 한 건뿐인 ECN 발행 기록. */
@Entity
@Table(name = "pdm_ecn")
class PdmEcn(
    @Column(name = "scope_id", nullable = false, length = 36, updatable = false)
    val scopeId: String,
    @Column(name = "eco_id", nullable = false, length = 36, updatable = false)
    val ecoId: String,
    @Column(name = "number", nullable = false, length = 64, updatable = false)
    val number: String,
    @Column(name = "title", nullable = false, length = 255, updatable = false)
    val title: String,
    @Column(name = "issued_by", nullable = false, length = 36, updatable = false)
    val issuedBy: String,
    @Column(name = "issued_at", nullable = false, updatable = false)
    val issuedAt: Instant,
) : VersionedEntity()

interface PdmEcoRepository : JpaRepository<PdmEco, String> {
    fun findByIdAndScopeId(id: String, scopeId: String): PdmEco?
    fun findAllByScopeIdOrderByNumberAsc(scopeId: String): List<PdmEco>
    fun existsByScopeIdAndNumber(scopeId: String, number: String): Boolean
    fun findAllByScopeIdAndOwnerIdAndStatus(scopeId: String, ownerId: String, status: EcoStatus): List<PdmEco>
    fun findAllByScopeIdAndOwnerIdAndStatusIn(scopeId: String, ownerId: String, statuses: Collection<EcoStatus>): List<PdmEco>

    fun countByOwnerIdAndStatusIn(ownerId: String, statuses: Collection<EcoStatus>): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(e.id, e.scopeId, concat(e.number, ' ', e.title), s.code)
        from PdmEco e, PdmScope s
        where s.id = e.scopeId and e.ownerId = :ownerId and e.status in :statuses
        order by e.number, s.code, e.id
        """,
    )
    fun findOwned(ownerId: String, statuses: Collection<EcoStatus>, limit: Limit): List<UserWorkRow>

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select e from PdmEco e where e.id = :id and e.scopeId = :scopeId")
    fun findByIdAndScopeIdForUpdate(id: String, scopeId: String): PdmEco?
}

interface PdmEcoItemRepository : JpaRepository<PdmEcoItem, String> {
    fun findAllByEcoIdOrderBySortNoAscIdAsc(ecoId: String): List<PdmEcoItem>
    fun findAllByEcoIdInOrderBySortNoAscIdAsc(ecoIds: Collection<String>): List<PdmEcoItem>
    fun deleteAllByEcoId(ecoId: String)
}

interface PdmEcnRepository : JpaRepository<PdmEcn, String> {
    fun findAllByEcoIdIn(ecoIds: Collection<String>): List<PdmEcn>
    fun existsByEcoId(ecoId: String): Boolean
    fun findByIdAndScopeId(id: String, scopeId: String): PdmEcn?
    fun findAllByScopeIdOrderByNumberAsc(scopeId: String): List<PdmEcn>
}
