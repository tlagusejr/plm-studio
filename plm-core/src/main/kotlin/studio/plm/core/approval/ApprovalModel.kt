package studio.plm.core.approval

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
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.persistence.VersionedEntity
import java.time.Instant

enum class ApprovalStatus { PENDING, APPROVED, REJECTED, WITHDRAWN }

enum class ApprovalStepStatus { WAITING, PENDING, APPROVED, REJECTED, CANCELLED }

enum class ApprovalDecision { APPROVE, REJECT, WITHDRAW }

@Entity
@Table(name = "core_approval_request")
class ApprovalRequest(
    subject: ExternalArtifactRef,
    scope: ScopeRef,
    @Column(name = "subject_title", nullable = false, length = 255, updatable = false)
    val subjectTitle: String,
    @Column(name = "requester_id", nullable = false, length = 36, updatable = false)
    val requesterId: String,
    @Column(name = "submitted_at", nullable = false, updatable = false)
    val submittedAt: Instant,
) : VersionedEntity() {
    @Column(name = "subject_module", nullable = false, length = 32, updatable = false)
    val subjectModule: String = subject.module

    @Column(name = "subject_type", nullable = false, length = 64, updatable = false)
    val subjectType: String = subject.entityType

    @Column(name = "subject_id", nullable = false, length = 64, updatable = false)
    val subjectId: String = subject.entityId

    @Column(name = "subject_revision_id", length = 64, updatable = false)
    val subjectRevisionId: String? = subject.revisionId

    @Column(name = "scope_module", nullable = false, length = 32, updatable = false)
    val scopeModule: String = scope.module

    @Column(name = "scope_id", nullable = false, length = 64, updatable = false)
    val scopeId: String = scope.id

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "status", nullable = false, length = 16)
    var status: ApprovalStatus = ApprovalStatus.PENDING
        protected set

    @Column(name = "current_seq", nullable = false)
    var currentSeq: Int = 1
        protected set

    /** PENDING 동안만 값이 있다. UNIQUE로 동일 대상의 대기 결재를 한 건으로 제한한다. */
    @Column(name = "pending_key", length = 170)
    var pendingKey: String? = pendingKeyOf(subject)
        protected set

    @Column(name = "completed_at")
    var completedAt: Instant? = null
        protected set

    val subjectRef: ExternalArtifactRef
        get() = ExternalArtifactRef(subjectModule, subjectType, subjectId, subjectRevisionId)

    val scopeRef: ScopeRef get() = ScopeRef(scopeModule, scopeId)

    internal fun advanceTo(seq: Int) {
        currentSeq = seq
    }

    internal fun complete(result: ApprovalStatus, at: Instant) {
        check(status == ApprovalStatus.PENDING && result != ApprovalStatus.PENDING) { "이미 끝난 결재 요청입니다." }
        status = result
        pendingKey = null
        completedAt = at
    }

    companion object {
        fun pendingKeyOf(subject: ExternalArtifactRef) = "${subject.module}/${subject.entityType}/${subject.entityId}"
    }
}

@Entity
@Table(name = "core_approval_step")
class ApprovalStep(
    @Column(name = "request_id", nullable = false, length = 36, updatable = false)
    val requestId: String,
    @Column(name = "seq", nullable = false, updatable = false)
    val seq: Int,
    @Column(name = "approver_id", nullable = false, length = 36, updatable = false)
    val approverId: String,
) : VersionedEntity() {
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "status", nullable = false, length = 16)
    var status: ApprovalStepStatus = if (seq == 1) ApprovalStepStatus.PENDING else ApprovalStepStatus.WAITING
        protected set

    @Column(name = "comment", length = 1000)
    var comment: String? = null
        protected set

    @Column(name = "decided_at")
    var decidedAt: Instant? = null
        protected set

    internal fun open() {
        status = ApprovalStepStatus.PENDING
    }

    internal fun decide(result: ApprovalStepStatus, comment: String?, at: Instant) {
        status = result
        this.comment = comment
        decidedAt = at
    }

    internal fun cancel() {
        status = ApprovalStepStatus.CANCELLED
    }
}

interface ApprovalRequestRepository : JpaRepository<ApprovalRequest, String> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select r from ApprovalRequest r where r.id = :id")
    fun findByIdForUpdate(id: String): ApprovalRequest?

    fun existsByPendingKey(pendingKey: String): Boolean

    fun findAllByRequesterIdOrderBySubmittedAtDescIdDesc(requesterId: String): List<ApprovalRequest>

    /** 현재 순번의 담당자가 [approverId]인 대기 결재. */
    @Query(
        """
        select r from ApprovalRequest r
        where r.status = studio.plm.core.approval.ApprovalStatus.PENDING
          and exists (
            select 1 from ApprovalStep s
            where s.requestId = r.id and s.seq = r.currentSeq and s.approverId = :approverId
              and s.status = studio.plm.core.approval.ApprovalStepStatus.PENDING
          )
        order by r.submittedAt desc, r.id desc
        """,
    )
    fun findPendingFor(approverId: String): List<ApprovalRequest>

    @Query(
        """
        select count(s) from ApprovalStep s, ApprovalRequest r
        where s.requestId = r.id and r.scopeModule = :scopeModule and r.scopeId = :scopeId
          and r.status = studio.plm.core.approval.ApprovalStatus.PENDING
          and s.approverId = :approverId
          and s.status in (studio.plm.core.approval.ApprovalStepStatus.PENDING, studio.plm.core.approval.ApprovalStepStatus.WAITING)
        """,
    )
    fun countUndecidedSteps(scopeModule: String, scopeId: String, approverId: String): Long

    /** 모든 범위에서 [approverId]가 아직 결정하지 않은 대기 결재. 차례가 아닌 단계도 센다. */
    @Query(
        """
        select count(r) from ApprovalRequest r
        where r.status = studio.plm.core.approval.ApprovalStatus.PENDING
          and exists (
            select 1 from ApprovalStep s
            where s.requestId = r.id and s.approverId = :approverId
              and s.status in (studio.plm.core.approval.ApprovalStepStatus.PENDING, studio.plm.core.approval.ApprovalStepStatus.WAITING)
          )
        """,
    )
    fun countUndecidedFor(approverId: String): Long

    @Query(
        """
        select r from ApprovalRequest r
        where r.status = studio.plm.core.approval.ApprovalStatus.PENDING
          and exists (
            select 1 from ApprovalStep s
            where s.requestId = r.id and s.approverId = :approverId
              and s.status in (studio.plm.core.approval.ApprovalStepStatus.PENDING, studio.plm.core.approval.ApprovalStepStatus.WAITING)
          )
        order by r.submittedAt, r.id
        """,
    )
    fun findUndecidedFor(approverId: String, limit: Limit): List<ApprovalRequest>

    fun countByRequesterIdAndStatus(requesterId: String, status: ApprovalStatus): Long

    fun findByRequesterIdAndStatusOrderBySubmittedAtAscIdAsc(requesterId: String, status: ApprovalStatus, limit: Limit): List<ApprovalRequest>

    fun existsByScopeModuleAndScopeIdAndStatus(scopeModule: String, scopeId: String, status: ApprovalStatus): Boolean
}

interface ApprovalStepRepository : JpaRepository<ApprovalStep, String> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select s from ApprovalStep s where s.requestId = :requestId order by s.seq")
    fun findByRequestIdForUpdate(requestId: String): List<ApprovalStep>

    fun findAllByRequestIdInOrderByRequestIdAscSeqAsc(requestIds: Collection<String>): List<ApprovalStep>
}

data class ApprovalStepView(
    val seq: Int,
    val approverId: String,
    val status: ApprovalStepStatus,
    val comment: String?,
    val decidedAt: Instant?,
)

data class ApprovalView(
    val id: String,
    val scopeRef: ScopeRef,
    val subjectRef: ExternalArtifactRef,
    val subjectTitle: String,
    val requesterId: String,
    val status: ApprovalStatus,
    val currentSeq: Int,
    val submittedAt: Instant,
    val completedAt: Instant?,
    val steps: List<ApprovalStepView>,
)

internal fun ApprovalRequest.toView(steps: List<ApprovalStep>) = ApprovalView(
    id = id,
    scopeRef = scopeRef,
    subjectRef = subjectRef,
    subjectTitle = subjectTitle,
    requesterId = requesterId,
    status = status,
    currentSeq = currentSeq,
    submittedAt = submittedAt,
    completedAt = completedAt,
    steps = steps.sortedBy { it.seq }.map { ApprovalStepView(it.seq, it.approverId, it.status, it.comment, it.decidedAt) },
)
