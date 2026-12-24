package studio.plm.pdm.vault

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import studio.plm.core.persistence.VersionedEntity
import java.time.Instant

/** 문서 마스터. 번호는 범위 안에서 유일하고 모든 개정의 소유는 core_revision이 갖는다. */
@Entity
@Table(name = "pdm_document")
class PdmDocument(
    @Column(name = "scope_id", nullable = false, length = 36, updatable = false)
    val scopeId: String,
    @Column(name = "number", nullable = false, length = 64, updatable = false)
    val number: String,
    title: String,
    ownerId: String,
) : VersionedEntity() {
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String = ownerId
        internal set

    @Column(name = "title", nullable = false, length = 255)
    var title: String = title
        internal set
}

/** 문서당 한 행뿐인 배타 체크아웃. PK는 document_id다. */
@Entity
@Table(name = "pdm_document_checkout")
class PdmDocumentCheckout(
    @Id
    @Column(name = "document_id", nullable = false, length = 36, updatable = false)
    val documentId: String,
    @Column(name = "user_id", nullable = false, length = 36, updatable = false)
    val userId: String,
    @Column(name = "checked_out_at", nullable = false, updatable = false)
    val checkedOutAt: Instant,
    @Column(name = "base_revision_id", nullable = false, length = 36, updatable = false)
    val baseRevisionId: String,
)

interface PdmDocumentRepository : JpaRepository<PdmDocument, String> {
    fun findByScopeIdAndNumber(scopeId: String, number: String): PdmDocument?
    fun existsByScopeIdAndNumber(scopeId: String, number: String): Boolean
    fun findAllByScopeIdOrderByNumberAsc(scopeId: String): List<PdmDocument>
    fun findAllByScopeIdAndOwnerId(scopeId: String, ownerId: String): List<PdmDocument>
    fun findByIdAndScopeId(id: String, scopeId: String): PdmDocument?

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select d from PdmDocument d where d.id = :id and d.scopeId = :scopeId")
    fun findByIdAndScopeIdForUpdate(id: String, scopeId: String): PdmDocument?
}

interface PdmDocumentCheckoutRepository : JpaRepository<PdmDocumentCheckout, String> {
    fun findByDocumentId(documentId: String): PdmDocumentCheckout?
    fun existsByDocumentId(documentId: String): Boolean
    fun findAllByDocumentIdIn(documentIds: Collection<String>): List<PdmDocumentCheckout>

    @Query(
        """
        select count(c) from PdmDocumentCheckout c, PdmDocument d
        where c.documentId = d.id and d.scopeId = :scopeId and c.userId = :userId
        """,
    )
    fun countByScopeIdAndUserId(scopeId: String, userId: String): Long
}
