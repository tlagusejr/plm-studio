package studio.plm.core.revision

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.LockModeType
import jakarta.persistence.PostLoad
import jakarta.persistence.PostPersist
import jakarta.persistence.PostUpdate
import jakarta.persistence.PreRemove
import jakarta.persistence.PreUpdate
import jakarta.persistence.Table
import jakarta.persistence.Transient
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.Repository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.persistence.VersionedEntity
import java.time.Instant

/**
 * 리비전 수명주기.
 *
 * PMS 응답 status는 IN_WORK→DRAFT, IN_REVIEW→IN_REVIEW, RELEASED→APPROVED, REJECTED→REJECTED로 매핑한다.
 */
enum class LifecycleState {
    IN_WORK,
    IN_REVIEW,
    RELEASED,
    REJECTED,

    /** 후속 모듈용 예약 상태. RELEASED는 상태까지 불변이므로 미릴리스 리비전의 폐기에만 쓸 수 있다. */
    OBSOLETE,
    ;

    fun canMoveTo(target: LifecycleState): Boolean = target in when (this) {
        IN_WORK -> setOf(IN_REVIEW, OBSOLETE)
        IN_REVIEW -> setOf(RELEASED, REJECTED, IN_WORK)
        REJECTED -> setOf(OBSOLETE)
        RELEASED, OBSOLETE -> emptySet()
    }

    val isFrozen: Boolean get() = this == RELEASED || this == OBSOLETE
}

@Entity
@Table(name = "core_revision")
class CoreRevision(
    owner: ExternalArtifactRef,
    number: RevisionNumber,
    @Column(name = "sequence_no", nullable = false, updatable = false)
    val sequenceNo: Int,
    @Column(name = "created_by", nullable = false, length = 36, updatable = false)
    val createdBy: String,
    note: String?,
) : VersionedEntity() {
    /** 작성 중일 때만 [writeNote]로 바꾼다. */
    @Column(name = "note", length = 1000)
    var note: String? = note
        protected set

    @Column(name = "owner_module", nullable = false, length = 32, updatable = false)
    val ownerModule: String = owner.module

    @Column(name = "owner_type", nullable = false, length = 64, updatable = false)
    val ownerType: String = owner.entityType

    @Column(name = "owner_id", nullable = false, length = 64, updatable = false)
    val ownerId: String = owner.entityId

    @Column(name = "revision_label", nullable = false, length = 32, updatable = false)
    val revisionLabel: String = number.label

    @Column(name = "iteration", nullable = false, updatable = false)
    val iteration: Int = number.iteration

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "lifecycle_state", nullable = false, length = 24)
    var lifecycleState: LifecycleState = LifecycleState.IN_WORK
        protected set

    /** DB에 마지막으로 저장된 상태. 동결된 행의 UPDATE/DELETE를 서비스 우회 경로에서도 막는다. */
    @Transient
    private var persistedState: LifecycleState? = null

    val ownerRef: ExternalArtifactRef get() = ExternalArtifactRef(ownerModule, ownerType, ownerId, id)

    val number: RevisionNumber get() = RevisionNumber(revisionLabel, iteration)

    internal fun moveTo(target: LifecycleState) {
        check(lifecycleState.canMoveTo(target)) { "$lifecycleState 에서 $target (으)로 전이할 수 없습니다." }
        lifecycleState = target
    }

    internal fun writeNote(value: String) {
        check(lifecycleState == LifecycleState.IN_WORK) { "$lifecycleState 리비전의 메모는 바꿀 수 없습니다." }
        note = value
    }

    @PostLoad
    @PostPersist
    @PostUpdate
    protected fun rememberPersistedState() {
        persistedState = lifecycleState
    }

    @PreUpdate
    @PreRemove
    protected fun rejectFrozenMutation() {
        check(persistedState?.isFrozen != true) { "$persistedState 리비전은 변경하거나 삭제할 수 없습니다." }
    }
}

/** 리비전당 파일 메타. 실파일은 저장하지 않으며 모든 열은 생성 후 고정이다. */
@Entity
@Table(name = "core_file_meta")
class CoreFileMeta(
    @Column(name = "revision_id", nullable = false, length = 36, updatable = false)
    val revisionId: String,
    @Column(name = "file_name", nullable = false, length = 255, updatable = false)
    val fileName: String,
    @Column(name = "size_bytes", nullable = false, updatable = false)
    val sizeBytes: Long,
    @Column(name = "sha256", nullable = false, length = 64, updatable = false)
    val sha256: String,
    /** 부록 A 예약 슬롯. */
    @Column(name = "mime_type", length = 128, updatable = false)
    val mimeType: String?,
    /** 부록 A 예약 슬롯. */
    @Column(name = "storage_key", length = 512, updatable = false)
    val storageKey: String?,
) : VersionedEntity()

interface CoreRevisionRepository : JpaRepository<CoreRevision, String> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select r from CoreRevision r where r.id in :ids order by r.id")
    fun findAllByIdForUpdate(ids: Collection<String>): List<CoreRevision>

    fun findFirstByOwnerModuleAndOwnerTypeAndOwnerIdOrderBySequenceNoDesc(
        ownerModule: String,
        ownerType: String,
        ownerId: String,
    ): CoreRevision?

    fun findAllByOwnerModuleAndOwnerTypeAndOwnerIdOrderBySequenceNoDesc(
        ownerModule: String,
        ownerType: String,
        ownerId: String,
    ): List<CoreRevision>

    @Query(
        """
        select r from CoreRevision r
        where r.ownerModule = :ownerModule and r.ownerType = :ownerType and r.ownerId in :ownerIds
          and r.sequenceNo = (
            select max(x.sequenceNo) from CoreRevision x
            where x.ownerModule = r.ownerModule and x.ownerType = r.ownerType and x.ownerId = r.ownerId
          )
        """,
    )
    fun findLatest(ownerModule: String, ownerType: String, ownerIds: Collection<String>): List<CoreRevision>

    @Query(
        """
        select r from CoreRevision r
        where r.ownerModule = :ownerModule and r.ownerType = :ownerType and r.ownerId in :ownerIds
          and r.sequenceNo = (
            select max(x.sequenceNo) from CoreRevision x
            where x.ownerModule = r.ownerModule and x.ownerType = r.ownerType and x.ownerId = r.ownerId
              and x.lifecycleState = studio.plm.core.revision.LifecycleState.RELEASED
          )
        """,
    )
    fun findLatestReleased(ownerModule: String, ownerType: String, ownerIds: Collection<String>): List<CoreRevision>

    /** 상관 부질의는 잠금 읽기가 아니어서 오래된 스냅샷을 볼 수 있다. 그래서 발행본을 모두 잠가 읽고 호출자가 고른다. */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query(
        """
        select r from CoreRevision r
        where r.ownerModule = :ownerModule and r.ownerType = :ownerType and r.ownerId in :ownerIds
          and r.lifecycleState = studio.plm.core.revision.LifecycleState.RELEASED
        order by r.ownerId, r.sequenceNo
        """,
    )
    fun findReleasedForUpdate(ownerModule: String, ownerType: String, ownerIds: Collection<String>): List<CoreRevision>

    @Query(
        """
        select r.id from CoreRevision r
        where r.ownerModule = :ownerModule and r.ownerType = :ownerType and r.ownerId in :ownerIds
          and (
            r.lifecycleState = studio.plm.core.revision.LifecycleState.RELEASED
            or r.sequenceNo = (
              select max(x.sequenceNo) from CoreRevision x
              where x.ownerModule = r.ownerModule and x.ownerType = r.ownerType and x.ownerId = r.ownerId
            )
          )
        """,
    )
    fun findLatestOrReleasedIds(ownerModule: String, ownerType: String, ownerIds: Collection<String>): List<String>
}

/** 추가와 조회만 연다. */
interface CoreFileMetaRepository : Repository<CoreFileMeta, String> {
    fun save(entity: CoreFileMeta): CoreFileMeta
    fun saveAndFlush(entity: CoreFileMeta): CoreFileMeta
    fun existsByRevisionId(revisionId: String): Boolean
    fun findAllByRevisionIdIn(revisionIds: Collection<String>): List<CoreFileMeta>
}

/** 파일 메타 입력. mimeType과 storageKey는 선택이다. */
data class FileMetaInput(
    val fileName: String,
    val sizeBytes: Long,
    val sha256: String,
    val mimeType: String? = null,
    val storageKey: String? = null,
)

data class FileMetaView(
    val id: String,
    val fileName: String,
    val sizeBytes: Long,
    val sha256: String,
    val mimeType: String?,
    val storageKey: String?,
)

data class RevisionView(
    val id: String,
    /** 소유 객체. revisionId에는 이 리비전의 ID가 들어 있다. */
    val ownerRef: ExternalArtifactRef,
    val revisionLabel: String,
    val iteration: Int,
    val sequenceNo: Int,
    val lifecycleState: LifecycleState,
    val createdBy: String,
    val createdAt: Instant,
    val note: String?,
    val file: FileMetaView?,
)

internal fun CoreRevision.toView(file: CoreFileMeta?) = RevisionView(
    id = id,
    ownerRef = ownerRef,
    revisionLabel = revisionLabel,
    iteration = iteration,
    sequenceNo = sequenceNo,
    lifecycleState = lifecycleState,
    createdBy = createdBy,
    createdAt = createdAt,
    note = note,
    file = file?.let { FileMetaView(it.id, it.fileName, it.sizeBytes, it.sha256, it.mimeType, it.storageKey) },
)

/**
 * 부록 A: 리비전이 RELEASED 또는 OBSOLETE가 될 때 같은 트랜잭션에서 발행한다.
 *
 * 구독자는 `@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)`를 쓴다. 1차에는
 * 프로세스 내부 알림용이며 전달을 보장하지 않는다.
 */
data class RevisionStateChangedEvent(
    val eventId: String,
    val ownerRef: ExternalArtifactRef,
    val scopeRef: ScopeRef,
    val revisionId: String,
    val revisionLabel: String,
    val iteration: Int,
    val lifecycleState: LifecycleState,
    /** 파일 메타가 없으면 null이다. */
    val sha256: String?,
    val actorId: String,
    val occurredAt: Instant,
)
