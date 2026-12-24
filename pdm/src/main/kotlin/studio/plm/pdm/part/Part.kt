package studio.plm.pdm.part

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import studio.plm.core.persistence.VersionedEntity

/** 품목 마스터. 품번은 범위 안에서 유일하고 생성 뒤 바뀌지 않는다. 속성은 개정 행에 있다. */
@Entity
@Table(name = "pdm_part")
class PdmPart(
    @Column(name = "scope_id", nullable = false, length = 36, updatable = false)
    val scopeId: String,
    @Column(name = "number", nullable = false, length = 64, updatable = false)
    val number: String,
    ownerId: String,
) : VersionedEntity() {
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String = ownerId
        internal set
}

/** 품목 개정 속성. id는 core_revision.id와 같다. 번호·상태·작성자는 core_revision에만 둔다. */
@Entity
@Table(name = "pdm_part_revision")
class PdmPartRevision(
    id: String,
    @Column(name = "part_id", nullable = false, length = 36, updatable = false)
    val partId: String,
    @Column(name = "name", nullable = false, length = 200)
    var name: String,
    @Column(name = "description", length = 2000)
    var description: String?,
    @Column(name = "unit", nullable = false, length = 16)
    var unit: String,
) : VersionedEntity(id)

interface PdmPartRepository : JpaRepository<PdmPart, String> {
    fun findByIdAndScopeId(id: String, scopeId: String): PdmPart?

    fun existsByScopeIdAndNumber(scopeId: String, number: String): Boolean

    fun findAllByScopeIdOrderByNumber(scopeId: String): List<PdmPart>

    fun findAllByScopeIdAndOwnerId(scopeId: String, ownerId: String): List<PdmPart>

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select p from PdmPart p where p.id = :id and p.scopeId = :scopeId")
    fun findForUpdate(@Param("id") id: String, @Param("scopeId") scopeId: String): PdmPart?
}

interface PdmPartRevisionRepository : JpaRepository<PdmPartRevision, String> {
    fun findByIdAndPartId(id: String, partId: String): PdmPartRevision?

    fun findAllByPartId(partId: String): List<PdmPartRevision>
}
