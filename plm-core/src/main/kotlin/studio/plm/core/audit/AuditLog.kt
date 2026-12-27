package studio.plm.core.audit

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.Immutable
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.Repository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.persistence.ImmutableEntity
import java.time.Instant
import java.util.UUID

@Entity
@Immutable
@Table(name = "core_audit_log")
class CoreAuditLog(
    @Column(name = "actor_id", nullable = false, length = 36)
    val actorId: String,
    scope: ScopeRef,
    subject: ExternalArtifactRef,
    @Column(name = "action", nullable = false, length = 64)
    val action: String,
    @Column(name = "before_state", length = 1000)
    val beforeState: String?,
    @Column(name = "after_state", length = 1000)
    val afterState: String?,
    @Column(name = "trace_id", length = 64)
    val traceId: String?,
    @Column(name = "occurred_at", nullable = false)
    val occurredAt: Instant,
    @Id
    @Column(name = "id", length = 36, nullable = false)
    private val id: String = UUID.randomUUID().toString(),
) : ImmutableEntity<String>() {
    @Column(name = "scope_module", nullable = false, length = 32)
    private val scopeModule: String = scope.module

    @Column(name = "scope_id", nullable = false, length = 64)
    private val scopeId: String = scope.id

    @Column(name = "subject_module", nullable = false, length = 32)
    private val subjectModule: String = subject.module

    @Column(name = "subject_type", nullable = false, length = 64)
    private val subjectType: String = subject.entityType

    @Column(name = "subject_id", nullable = false, length = 64)
    private val subjectId: String = subject.entityId

    @Column(name = "subject_revision_id", length = 64)
    private val subjectRevisionId: String? = subject.revisionId

    override fun getId(): String = id

    val scopeRef: ScopeRef get() = ScopeRef(scopeModule, scopeId)

    fun toView(includeState: Boolean = true) = AuditView(
        id = id,
        actorId = actorId,
        action = action,
        subjectRef = ExternalArtifactRef(subjectModule, subjectType, subjectId, subjectRevisionId),
        beforeState = if (includeState) beforeState else null,
        afterState = if (includeState) afterState else null,
        occurredAt = occurredAt,
        traceId = traceId,
    )
}

/** 추가와 조회만 연다. 수정·삭제 메서드는 두지 않는다. */
interface CoreAuditLogRepository : Repository<CoreAuditLog, String> {
    fun save(entity: CoreAuditLog): CoreAuditLog
    fun saveAndFlush(entity: CoreAuditLog): CoreAuditLog
    fun findByScopeModuleAndScopeIdOrderByOccurredAtDescIdDesc(
        scopeModule: String,
        scopeId: String,
        limit: Limit,
    ): List<CoreAuditLog>

    @Query(
        """
        select l from CoreAuditLog l
        where l.scopeModule = :scopeModule
          and (l.scopeId in :scopeIds or (l.scopeId = :authScopeId and l.action in :authActions))
        order by l.occurredAt desc, l.id desc
        """,
    )
    fun findAdminChanges(
        scopeModule: String,
        scopeIds: Collection<String>,
        authScopeId: String,
        authActions: Collection<String>,
        limit: Limit,
    ): List<CoreAuditLog>

    @Query(
        """
        select l from CoreAuditLog l
        where l.scopeModule = :scopeModule and l.scopeId = :scopeId and l.subjectId not in :hidden
        order by l.occurredAt desc, l.id desc
        """,
    )
    fun findWithoutSubjects(scopeModule: String, scopeId: String, hidden: Collection<String>, limit: Limit): List<CoreAuditLog>

    /** 범위와 다른 모듈의 대상. [module, entityType, entityId] 순이며 개정은 구분하지 않는다. */
    @Query(
        """
        select distinct l.subjectModule, l.subjectType, l.subjectId from CoreAuditLog l
        where l.scopeModule = :scopeModule and l.scopeId = :scopeId and l.subjectModule <> :scopeModule
        """,
    )
    fun findForeignSubjects(scopeModule: String, scopeId: String): List<Array<Any>>

    fun countByScopeModuleAndScopeId(scopeModule: String, scopeId: String): Long
}

/** GET P/audit 항목. */
data class AuditView(
    val id: String,
    val actorId: String,
    val action: String,
    val subjectRef: ExternalArtifactRef,
    val beforeState: String?,
    val afterState: String?,
    val occurredAt: Instant,
    val traceId: String?,
)
