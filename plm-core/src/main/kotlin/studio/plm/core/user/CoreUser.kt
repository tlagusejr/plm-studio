package studio.plm.core.user

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import studio.plm.core.common.Normalizers
import studio.plm.core.persistence.VersionedEntity

@Entity
@Table(name = "core_user")
class CoreUser(
    login: String,
    displayName: String,
    systemRole: SystemRole,
    active: Boolean = true,
) : VersionedEntity() {
    /** 항상 소문자로 정규화해 저장한다. */
    @Column(name = "login", nullable = false, length = 64, updatable = false)
    val login: String = Normalizers.login(login)

    @Column(name = "display_name", nullable = false, length = 100)
    var displayName: String = displayName
        protected set

    @jakarta.persistence.Enumerated(jakarta.persistence.EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "system_role", nullable = false, length = 16)
    var systemRole: SystemRole = systemRole
        protected set

    @Column(name = "active", nullable = false)
    var active: Boolean = active
        protected set

    fun deactivate() {
        active = false
    }

    fun reactivate() {
        active = true
    }

    fun changeRole(role: SystemRole) {
        systemRole = role
    }

    fun toActor() = Actor(id, login, displayName, systemRole)

    fun toView() = UserView(id, login, displayName, systemRole)
}

interface CoreUserRepository : JpaRepository<CoreUser, String> {
    fun findByLogin(login: String): CoreUser?
    fun existsByLogin(login: String): Boolean
    fun findAllByActiveTrueOrderByLogin(): List<CoreUser>
    fun findAllByOrderByLogin(): List<CoreUser>

    /** PK 한 건만 잠근다. 역할이나 활성 여부로 찾아 잠그면 인덱스가 없어 모든 사용자가 잠길 수 있다. */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select u from CoreUser u where u.id = :id")
    fun findByIdForUpdate(id: String): CoreUser?
}
