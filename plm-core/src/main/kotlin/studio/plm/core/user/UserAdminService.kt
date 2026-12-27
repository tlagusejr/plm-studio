package studio.plm.core.user

import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.AuditView
import studio.plm.core.auth.AuthService
import studio.plm.core.auth.CoreAuthSessionRepository
import studio.plm.core.auth.CoreUserCredential
import studio.plm.core.auth.CoreUserCredentialRepository
import studio.plm.core.auth.PasswordHasher
import studio.plm.core.cache.AfterCommitCacheEvictor
import studio.plm.core.cache.CacheAdminService
import studio.plm.core.code.CommonCodeService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.event.TransactionGuard
import studio.plm.core.numbering.NumberingService
import studio.plm.core.setting.SystemSettingService
import studio.plm.core.time.nowUtc
import java.time.Clock

/** 관리자 화면의 사용자. version은 사용자마다 따로이며 다음 쓰기의 If-Match 값이다. */
data class AdminUser(
    val id: String,
    val login: String,
    val displayName: String,
    val systemRole: SystemRole,
    val active: Boolean,
    val version: Long,
)

/**
 * ADMIN의 사용자 관리.
 *
 * 쓰기는 요청자와 대상의 `core_user` 행을 ID 순서로 잠그고, 잠근 요청자가 아직 활성 ADMIN인지 다시 확인한다. 자기 자신은 내리거나
 * 비활성화할 수 없으므로 커밋할 때 활성 ADMIN인 요청자가 항상 남는다.
 */
@Service
class UserAdminService(
    private val users: CoreUserRepository,
    private val creator: UserService,
    private val audit: AuditLogService,
    private val authSessions: CoreAuthSessionRepository,
    private val credentials: CoreUserCredentialRepository,
    private val passwordHasher: PasswordHasher,
    private val cacheEvictor: AfterCommitCacheEvictor,
    private val clock: Clock,
    transactionManager: PlatformTransactionManager,
) {
    private val tx = TransactionTemplate(transactionManager)

    /** 비활성 사용자도 포함한다. */
    @Transactional(readOnly = true)
    fun list(actor: Actor): List<AdminUser> {
        actor.requireAdmin()
        return users.findAllByOrderByLogin().map { it.toAdminUser() }
    }

    @Transactional(readOnly = true)
    fun audit(actor: Actor): List<AuditView> {
        actor.requireAdmin()
        return audit.listAdminChanges(
            ADMIN_AUDIT_SCOPES,
            AuthService.AUTH_SCOPE,
            setOf(AuthService.ACTION_INITIAL_PASSWORD_SET, AuthService.ACTION_PASSWORD_RESET),
        )
    }

    fun create(
        actor: Actor,
        login: String,
        displayName: String,
        systemRole: SystemRole,
        initialPassword: String? = null,
    ): AdminUser {
        UserService.requireValid(login, displayName)
        val rawPassword = initialPassword?.takeIf { it.isNotEmpty() }
        val passwordHash = if (rawPassword != null) {
            passwordHasher.validatePolicy(rawPassword, "initialPassword")
            passwordHasher.encode(rawPassword)
        } else {
            null
        }
        return write(actor) {
            lock(actor)
            val id = creator.create(login, displayName, systemRole).id
            val user = users.findById(id).orElseThrow()
            if (passwordHash != null) {
                credentials.saveAndFlush(
                    CoreUserCredential(
                        userId = user.id,
                        passwordHash = passwordHash,
                        mustChangePassword = true,
                        passwordUpdatedAt = clock.nowUtc(),
                    ),
                )
            }
            record(actor, user, "USER_CREATED", null, "login=${user.login}, role=${user.systemRole}")
            if (passwordHash != null) {
                audit.record(
                    actor.userId, AuthService.AUTH_SCOPE, ExternalArtifactRef(ModuleCodes.CORE, USER, user.id),
                    AuthService.ACTION_INITIAL_PASSWORD_SET,
                )
            }
            user
        }
    }

    fun changeRole(actor: Actor, userId: String, expectedVersion: Long, systemRole: SystemRole): AdminUser =
        change(actor, userId, expectedVersion, { it.systemRole == systemRole }) { user ->
            val before = user.systemRole
            user.changeRole(systemRole)
            Change("USER_ROLE_CHANGED", before.name, systemRole.name)
        }

    fun changeActive(actor: Actor, userId: String, expectedVersion: Long, active: Boolean): AdminUser =
        change(actor, userId, expectedVersion, { it.active == active }) { user ->
            if (active) {
                user.reactivate()
                Change("USER_REACTIVATED", INACTIVE, ACTIVE)
            } else {
                user.deactivate()
                authSessions.revokeAllActiveByUserId(user.id, clock.nowUtc())
                Change("USER_DEACTIVATED", ACTIVE, INACTIVE)
            }
        }

    private class Change(val action: String, val before: String, val after: String)

    private fun change(
        actor: Actor,
        userId: String,
        expectedVersion: Long,
        unchanged: (CoreUser) -> Boolean,
        apply: (CoreUser) -> Change,
    ): AdminUser = write(actor) {
        val user = lock(actor, userId) ?: throw PlmException.notFound(USER_NOT_FOUND)
        if (user.version != expectedVersion) throw PlmException.staleVersion()
        if (!unchanged(user)) {
            // 요청자는 활성 ADMIN이므로 자신의 값을 바꾸는 요청은 내리기와 비활성화뿐이다.
            if (user.id == actor.userId) throw PlmException.invalidTransition(SELF_CHANGE)
            val change = apply(user)
            users.flush()
            record(actor, user, change.action, change.before, change.after)
            cacheEvictor.evictUser(user.login)
        }
        user
    }

    /**
     * 새 트랜잭션에서 실행한다. 바깥 트랜잭션에 참여하면 잠그기 전에 읽은 값이 영속성 컨텍스트에 남아 있을 수 있어 거부한다.
     */
    private fun write(actor: Actor, block: () -> CoreUser): AdminUser {
        actor.requireAdmin()
        TransactionGuard.requireInactive("사용자 관리")
        return checkNotNull(tx.execute { block().toAdminUser() })
    }

    /**
     * 트랜잭션의 첫 SQL이어야 한다. 앞에서 일반 조회를 하면 MySQL REPEATABLE READ가 그 시점의 값을 계속 보여 준다.
     *
     * 잠근 대상을 돌려준다. 없거나 표준 표기가 아니면 null이다.
     */
    private fun lock(actor: Actor, targetId: String? = null): CoreUser? {
        val locked = setOfNotNull(actor.userId, targetId?.takeIf(EntityIds::isCanonical)).sorted()
            .mapNotNull(users::findByIdForUpdate).associateBy { it.id }
        val requester = locked[actor.userId]
        if (requester == null || !requester.active || requester.systemRole != SystemRole.ADMIN) throw PlmException.forbidden()
        return locked[targetId]
    }

    private fun record(actor: Actor, user: CoreUser, action: String, before: String?, after: String) =
        audit.record(actor.userId, SCOPE, ExternalArtifactRef(ModuleCodes.CORE, USER, user.id), action, before, after)

    private fun CoreUser.toAdminUser() = AdminUser(id, login, displayName, systemRole, active, checkNotNull(version))

    private companion object {
        const val USER = "USER"
        const val ACTIVE = "ACTIVE"
        const val INACTIVE = "INACTIVE"
        const val SELF_CHANGE = "자신의 관리자 권한은 내리거나 비활성화할 수 없습니다. 다른 관리자가 바꿔야 합니다."
        val SCOPE = ScopeRef(ModuleCodes.CORE, "USERS")
        val ADMIN_AUDIT_SCOPES = listOf(SCOPE.id, CacheAdminService.SCOPE.id, CommonCodeService.SCOPE.id, SystemSettingService.SCOPE.id, NumberingService.SCOPE.id)
    }
}

internal const val USER_NOT_FOUND = "사용자를 찾을 수 없습니다."

/** 대상이 있는지 알리지 않도록 대상을 읽기 전에 부른다. */
internal fun Actor.requireAdmin() {
    if (!isAdmin) throw PlmException.forbidden()
}
