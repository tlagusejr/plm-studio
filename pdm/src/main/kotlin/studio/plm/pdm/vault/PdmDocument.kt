package studio.plm.pdm.vault

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.UserWorkRow
import studio.plm.pdm.shared.LATEST_IS_OPEN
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
    @Query(
        """
        select new studio.plm.pdm.vault.VolumeReference(f.id, f.storageKey, f.sizeBytes)
        from CoreFileMeta f, CoreRevision r
        where r.id = f.revisionId and r.ownerModule = 'PDM' and r.ownerType = 'DOCUMENT'
          and f.id > :after
        order by f.id
        """,
    )
    fun volumeReferences(after: String, limit: Limit): List<VolumeReference>

    /** 지정한 문서의 모든 이력 파일. 쓰기 하나가 다루는 문서만 받는다. */
    @Query(
        """
        select new studio.plm.pdm.vault.VolumeReference(f.id, f.storageKey, f.sizeBytes)
        from CoreFileMeta f, CoreRevision r
        where r.id = f.revisionId and r.ownerModule = 'PDM' and r.ownerType = 'DOCUMENT'
          and r.ownerId in :documentIds
        order by f.id
        """,
    )
    fun volumeReferencesOf(documentIds: Collection<String>): List<VolumeReference>

    fun existsByScopeIdAndNumber(scopeId: String, number: String): Boolean
    fun findAllByScopeIdOrderByNumberAsc(scopeId: String): List<PdmDocument>
    fun findAllByScopeIdAndOwnerId(scopeId: String, ownerId: String): List<PdmDocument>
    fun findByIdAndScopeId(id: String, scopeId: String): PdmDocument?

    /** 최신 개정이 작성 중이거나 결재 중인 소유 문서. */
    @Query(
        """
        select count(d) from PdmDocument d, CoreRevision r
        where d.ownerId = :ownerId and r.ownerModule = 'PDM' and r.ownerType = 'DOCUMENT' and r.ownerId = d.id and $LATEST_IS_OPEN
        """,
    )
    fun countUnreleasedOwned(ownerId: String): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(d.id, d.scopeId, concat(d.number, ' ', d.title), s.code)
        from PdmDocument d, CoreRevision r, PdmScope s
        where s.id = d.scopeId
          and d.ownerId = :ownerId and r.ownerModule = 'PDM' and r.ownerType = 'DOCUMENT' and r.ownerId = d.id and $LATEST_IS_OPEN
        order by d.number, s.code, d.id
        """,
    )
    fun findUnreleasedOwned(ownerId: String, limit: Limit): List<UserWorkRow>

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

    fun countByUserId(userId: String): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(d.id, d.scopeId, concat(d.number, ' ', d.title), s.code)
        from PdmDocumentCheckout c, PdmDocument d, PdmScope s
        where d.id = c.documentId and s.id = d.scopeId and c.userId = :userId
        order by d.number, s.code, d.id
        """,
    )
    fun findCheckedOut(userId: String, limit: Limit): List<UserWorkRow>
}
