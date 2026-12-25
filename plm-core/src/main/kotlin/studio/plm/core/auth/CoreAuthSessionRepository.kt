package studio.plm.core.auth

import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Modifying
import org.springframework.data.jpa.repository.Query
import java.time.Instant

interface CoreAuthSessionRepository : JpaRepository<CoreAuthSession, String> {
    fun findByTokenHash(tokenHash: String): CoreAuthSession?

    fun findAllByUserIdAndRevokedAtIsNull(userId: String): List<CoreAuthSession>

    @Modifying(clearAutomatically = false, flushAutomatically = true)
    @Query("update CoreAuthSession s set s.revokedAt = :now where s.userId = :userId and s.revokedAt is null")
    fun revokeAllActiveByUserId(userId: String, now: Instant): Int

    @Modifying(clearAutomatically = false, flushAutomatically = true)
    @Query("update CoreAuthSession s set s.revokedAt = :now where s.tokenHash = :tokenHash and s.revokedAt is null")
    fun revokeByTokenHash(tokenHash: String, now: Instant): Int

    @Modifying(clearAutomatically = false, flushAutomatically = true)
    @Query("update CoreAuthSession s set s.lastSeenAt = :now where s.id = :id and s.revokedAt is null")
    fun updateLastSeen(id: String, now: Instant): Int
}
