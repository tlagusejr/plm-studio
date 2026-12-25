package studio.plm.core.auth

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.PostLoad
import jakarta.persistence.PostPersist
import jakarta.persistence.Table
import jakarta.persistence.Transient
import org.springframework.data.domain.Persistable
import studio.plm.core.persistence.entityClass
import java.time.Instant
import java.util.UUID

/**
 * 불투명 세션 저장소 엔티티. DB에는 세션 토큰 원문이 아닌 SHA-256 해시만 저장한다.
 *
 * `Persistable`의 `isNew()`를 직접 구현해 신규 저장 시 추가 SELECT 없이 INSERT 1건만 실행한다.
 */
@Entity
@Table(name = "core_auth_session")
class CoreAuthSession(
    @Column(name = "user_id", nullable = false, length = 36, updatable = false)
    val userId: String,
    @Column(name = "token_hash", nullable = false, length = 64, updatable = false)
    val tokenHash: String,
    @Column(name = "csrf_token", nullable = false, length = 64, updatable = false)
    val csrfToken: String,
    @Column(name = "expires_at", nullable = false)
    val expiresAt: Instant,
    @Column(name = "created_at", nullable = false, updatable = false)
    val createdAt: Instant,
    @Id
    @Column(name = "id", length = 36, nullable = false, updatable = false)
    private val id: String = UUID.randomUUID().toString(),
) : Persistable<String> {

    @Column(name = "revoked_at")
    var revokedAt: Instant? = null
        protected set

    @Column(name = "last_seen_at", nullable = false)
    var lastSeenAt: Instant = createdAt
        protected set

    @Transient
    private var newEntity: Boolean = true

    override fun getId(): String = id

    @Transient
    override fun isNew(): Boolean = newEntity

    @PostPersist
    @PostLoad
    protected fun markPersisted() {
        newEntity = false
    }

    fun isActive(now: Instant): Boolean = revokedAt == null && expiresAt.isAfter(now)

    fun revoke(now: Instant) {
        if (revokedAt == null) {
            revokedAt = now
        }
    }

    fun touch(now: Instant) {
        lastSeenAt = now
    }

    override fun equals(other: Any?): Boolean =
        this === other || (other is CoreAuthSession && entityClass(this) == entityClass(other) && id == other.id)

    override fun hashCode(): Int = id.hashCode()

    override fun toString(): String = "${entityClass(this).simpleName}(id=$id, userId=$userId)"
}
