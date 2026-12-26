package studio.plm.core.setting

import jakarta.persistence.LockModeType
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query

interface CoreSystemSettingRepository : JpaRepository<CoreSystemSetting, String> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select s from CoreSystemSetting s where s.id = :id")
    fun findByIdForUpdate(id: String): CoreSystemSetting?
}
