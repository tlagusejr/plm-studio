package studio.plm.core.auth

import jakarta.persistence.LockModeType
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query

interface CoreUserCredentialRepository : JpaRepository<CoreUserCredential, String> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select c from CoreUserCredential c where c.userId = :userId")
    fun findByUserIdForUpdate(userId: String): CoreUserCredential?
}
