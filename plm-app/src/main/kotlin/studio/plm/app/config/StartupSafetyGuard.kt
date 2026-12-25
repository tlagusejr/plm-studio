package studio.plm.app.config

import org.springframework.boot.SpringApplication
import org.springframework.boot.env.EnvironmentPostProcessor
import org.springframework.core.Ordered
import org.springframework.core.env.ConfigurableEnvironment
import org.springframework.core.env.Environment
import org.springframework.core.env.Profiles

/**
 * 위험한 조합의 기동을 빈 생성·DB 접속 전에 거부한다.
 *
 * - prod: H2(또는 MySQL이 아닌 DB), 데모 모드, 시드, H2 콘솔을 허용하지 않는다.
 * - 로컬 문서 저장소(plm.pdm.vault): local 또는 test 프로파일에서만 켤 수 있고 저장 루트가 필요하다.
 * - 그 밖: 데모 모드는 local 또는 test 프로파일에서만 켤 수 있다.
 */
class StartupSafetyGuard : EnvironmentPostProcessor, Ordered {
    override fun getOrder(): Int = Ordered.LOWEST_PRECEDENCE

    override fun postProcessEnvironment(environment: ConfigurableEnvironment, application: SpringApplication) = verify(environment)

    companion object {
        fun verify(environment: Environment) {
            val demo = environment.flag("plm.demo-mode.enabled") || environment.flag("plm.demo-mode.seed")
            if (environment.acceptsProfiles(Profiles.of("prod"))) {
                val url = environment.getProperty("spring.datasource.url").orEmpty()
                check(url.startsWith("jdbc:mysql:")) { "prod 프로파일은 MySQL만 허용합니다. DB_URL을 jdbc:mysql: 주소로 지정하세요." }
                check(!demo) { "prod 프로파일에서는 데모 모드와 시드를 켤 수 없습니다." }
                check(!environment.flag("spring.h2.console.enabled")) { "prod 프로파일에서는 H2 콘솔을 켤 수 없습니다." }
                check(!environment.acceptsProfiles(Profiles.of("local | test"))) { "prod는 local·test 프로파일과 함께 켤 수 없습니다." }
                val bcryptStrength = environment.getProperty("plm.auth.bcrypt-strength", Int::class.java, 10)
                check(bcryptStrength >= 10) { "prod 프로파일에서는 BCrypt strength가 10 이상이어야 합니다." }
                val cookieSecure = environment.getProperty("plm.auth.cookie-secure", Boolean::class.java, true)
                check(cookieSecure) { "prod 프로파일에서는 plm.auth.cookie-secure를 켜야 합니다." }
            }
            check(!demo || environment.acceptsProfiles(Profiles.of("local | test"))) {
                "데모 모드와 시드는 local 또는 test 프로파일에서만 켤 수 있습니다."
            }
            if (environment.flag("plm.pdm.vault.enabled")) {
                check(environment.acceptsProfiles(Profiles.of("(local | test) & !prod"))) {
                    "로컬 문서 저장소는 local 또는 test 프로파일에서만 켤 수 있습니다."
                }
                check(!environment.getProperty("plm.pdm.vault.root").isNullOrBlank()) { "로컬 문서 저장소에는 plm.pdm.vault.root가 필요합니다." }
            }
        }

        private fun Environment.flag(name: String): Boolean = getProperty(name, Boolean::class.java, false)
    }
}
