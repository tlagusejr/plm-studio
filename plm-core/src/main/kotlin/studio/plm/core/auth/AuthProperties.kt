package studio.plm.core.auth

import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.Configuration

/**
 * 실제 로그인 인증 설정. 비밀번호 항목은 로그나 toString()에 절대 노출하지 않는다.
 */
@ConfigurationProperties("plm.auth")
class AuthProperties(
    val bcryptStrength: Int = 10,
    val sessionTtlHours: Long = 12,
    val cookieSecure: Boolean = false,
    val maxFailedAttempts: Int = 5,
    val lockMinutes: Long = 15,
    val bootstrapAdminLogin: String = "",
    val bootstrapAdminPassword: String = "",
    val demoPassword: String = "",
) {
    init {
        require(bcryptStrength in 4..31) { "plm.auth.bcrypt-strength는 4..31 범위여야 합니다." }
        require(sessionTtlHours > 0) { "plm.auth.session-ttl-hours는 1 이상이어야 합니다." }
        require(maxFailedAttempts > 0) { "plm.auth.max-failed-attempts는 1 이상이어야 합니다." }
        require(lockMinutes > 0) { "plm.auth.lock-minutes는 1 이상이어야 합니다." }
    }

    override fun toString(): String =
        "AuthProperties(bcryptStrength=$bcryptStrength, sessionTtlHours=$sessionTtlHours, cookieSecure=$cookieSecure, " +
            "maxFailedAttempts=$maxFailedAttempts, lockMinutes=$lockMinutes, bootstrapAdminLogin='$bootstrapAdminLogin', " +
            "bootstrapAdminPassword=***, demoPassword=***)"
}

/** plm-core 슬라이스 테스트와 전체 앱 모두에서 AuthProperties를 바인딩한다. */
@Configuration
@EnableConfigurationProperties(AuthProperties::class)
class AuthConfiguration
