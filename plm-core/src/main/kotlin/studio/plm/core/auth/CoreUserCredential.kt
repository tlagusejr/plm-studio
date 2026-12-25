package studio.plm.core.auth

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EntityListeners
import jakarta.persistence.Id
import jakarta.persistence.Table
import jakarta.persistence.Version
import org.springframework.data.annotation.CreatedDate
import org.springframework.data.annotation.LastModifiedDate
import org.springframework.data.jpa.domain.support.AuditingEntityListener
import studio.plm.core.persistence.entityClass
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * 사용자 비밀번호 자격 증명. core_user와 별도 테이블로 분리해 해시를 조회·계약 영역에서 원천 격리한다.
 *
 * `version`이 null로 시작하므로 Spring Data JPA가 추가 SELECT 없이 바로 INSERT(persist)한다.
 */
@Entity
@Table(name = "core_user_credential")
@EntityListeners(AuditingEntityListener::class)
class CoreUserCredential(
    @Id
    @Column(name = "user_id", length = 36, nullable = false, updatable = false)
    val userId: String,
    passwordHash: String,
    mustChangePassword: Boolean,
    passwordUpdatedAt: Instant,
) {
    @Column(name = "password_hash", nullable = false, length = 100)
    var passwordHash: String = passwordHash
        protected set

    @Column(name = "must_change_password", nullable = false)
    var mustChangePassword: Boolean = mustChangePassword
        protected set

    @Column(name = "failed_attempts", nullable = false)
    var failedAttempts: Int = 0
        protected set

    @Column(name = "locked_until")
    var lockedUntil: Instant? = null
        protected set

    @Column(name = "password_updated_at", nullable = false)
    var passwordUpdatedAt: Instant = passwordUpdatedAt
        protected set

    @Version
    @Column(name = "version", nullable = false)
    var version: Long? = null
        protected set

    @CreatedDate
    @Column(name = "created_at", nullable = false, updatable = false)
    lateinit var createdAt: Instant
        protected set

    @LastModifiedDate
    @Column(name = "updated_at", nullable = false)
    lateinit var updatedAt: Instant
        protected set

    fun isLocked(now: Instant): Boolean = lockedUntil?.isAfter(now) == true

    fun recordFailure(now: Instant, maxAttempts: Int, lockMinutes: Long) {
        if (lockedUntil != null && !lockedUntil!!.isAfter(now)) {
            failedAttempts = 0
            lockedUntil = null
        }
        failedAttempts += 1
        if (failedAttempts >= maxAttempts) {
            lockedUntil = now.plus(lockMinutes, ChronoUnit.MINUTES)
        }
    }

    fun recordSuccess() {
        failedAttempts = 0
        lockedUntil = null
    }

    fun changePassword(newPasswordHash: String, now: Instant, mustChange: Boolean) {
        passwordHash = newPasswordHash
        mustChangePassword = mustChange
        failedAttempts = 0
        lockedUntil = null
        passwordUpdatedAt = now
    }

    override fun equals(other: Any?): Boolean =
        this === other || (other is CoreUserCredential && entityClass(this) == entityClass(other) && userId == other.userId)

    override fun hashCode(): Int = userId.hashCode()

    override fun toString(): String =
        "${entityClass(this).simpleName}(userId=$userId, mustChangePassword=$mustChangePassword, failedAttempts=$failedAttempts)"
}
