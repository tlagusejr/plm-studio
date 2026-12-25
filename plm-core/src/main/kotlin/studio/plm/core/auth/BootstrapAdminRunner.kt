package studio.plm.core.auth

import org.slf4j.LoggerFactory
import org.springframework.boot.ApplicationArguments
import org.springframework.boot.ApplicationRunner
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.cache.AfterCommitCacheEvictor
import studio.plm.core.common.Normalizers
import studio.plm.core.time.nowUtc
import studio.plm.core.user.CoreUser
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import java.time.Clock

/**
 * 초기 관리자 부트스트랩 러너.
 *
 * `PLM_BOOTSTRAP_ADMIN_LOGIN`과 `PLM_BOOTSTRAP_ADMIN_PASSWORD`가 모두 설정되어 있고
 * 활성 ADMIN이 0명일 때만 1회 초기 관리자를 생성한다(`must_change_password = true`).
 * 비밀번호 원문과 해시는 로그에 절대 남기지 않는다.
 */
@Component
@Order(Ordered.LOWEST_PRECEDENCE)
class BootstrapAdminRunner(
    private val props: AuthProperties,
    private val users: CoreUserRepository,
    private val credentials: CoreUserCredentialRepository,
    private val passwordHasher: PasswordHasher,
    private val cacheEvictor: AfterCommitCacheEvictor,
    private val clock: Clock,
    transactionManager: PlatformTransactionManager,
) : ApplicationRunner {
    private val log = LoggerFactory.getLogger(javaClass)
    private val tx = TransactionTemplate(transactionManager)

    override fun run(args: ApplicationArguments) {
        bootstrapIfNeeded()
    }

    fun bootstrapIfNeeded(): Boolean {
        val rawLogin = props.bootstrapAdminLogin
        val rawPassword = props.bootstrapAdminPassword
        if (rawLogin.isBlank() && rawPassword.isBlank()) return false
        if (rawLogin.isBlank() || rawPassword.isBlank()) {
            log.warn("초기 관리자 부트스트랩 설정이 불완전하여 건너뜁니다. PLM_BOOTSTRAP_ADMIN_LOGIN과 PLM_BOOTSTRAP_ADMIN_PASSWORD를 모두 지정하세요.")
            return false
        }

        val normalizedLogin = Normalizers.login(rawLogin)
        UserService.requireValid(normalizedLogin, DEFAULT_DISPLAY_NAME)
        passwordHasher.validatePolicy(rawPassword, "bootstrapAdminPassword")

        val encodedPassword = passwordHasher.encode(rawPassword)
        val created = checkNotNull(
            tx.execute {
                val hasActiveAdmin = users.findAllByActiveTrueOrderByLogin().any { it.systemRole == SystemRole.ADMIN }
                if (hasActiveAdmin) {
                    return@execute false
                }
                if (users.existsByLogin(normalizedLogin)) {
                    log.warn("초기 관리자 부트스트랩 대상 login={}이 이미 존재해 건너뜁니다.", normalizedLogin)
                    return@execute false
                }
                val savedUser = users.saveAndFlush(CoreUser(normalizedLogin, DEFAULT_DISPLAY_NAME, SystemRole.ADMIN))
                credentials.saveAndFlush(
                    CoreUserCredential(
                        userId = savedUser.id,
                        passwordHash = encodedPassword,
                        mustChangePassword = true,
                        passwordUpdatedAt = clock.nowUtc(),
                    ),
                )
                cacheEvictor.evictUser(normalizedLogin)
                true
            },
        )
        if (created) {
            log.info("초기 관리자 계정을 생성했습니다. login={}", normalizedLogin)
        }
        return created
    }

    private companion object {
        const val DEFAULT_DISPLAY_NAME = "시스템 관리자"
    }
}
