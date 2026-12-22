package studio.plm.it.core

import org.assertj.core.api.Assertions.assertThatCode
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.mock.env.MockEnvironment
import studio.plm.app.config.StartupSafetyGuard

class StartupSafetyGuardTest {
    private val mysqlUrl = "spring.datasource.url" to "jdbc:mysql://db/plm"

    @Test
    fun `prod는 MySQL이고 데모와 콘솔이 꺼져 있을 때만 허용한다`() {
        assertThatCode { StartupSafetyGuard.verify(env("prod", mysqlUrl)) }.doesNotThrowAnyException()
        assertRejected("prod", "spring.datasource.url" to "jdbc:h2:mem:x")
        assertRejected("prod")
        assertRejected("prod", mysqlUrl, "plm.demo-mode.enabled" to "true")
        assertRejected("prod", mysqlUrl, "plm.demo-mode.seed" to "true")
        assertRejected("prod", mysqlUrl, "spring.h2.console.enabled" to "true")
    }

    @Test
    fun `데모 모드는 local과 test에서만 켤 수 있다`() {
        assertThatCode { StartupSafetyGuard.verify(env("local", "plm.demo-mode.enabled" to "true")) }.doesNotThrowAnyException()
        assertThatCode { StartupSafetyGuard.verify(env("test", "plm.demo-mode.enabled" to "true")) }.doesNotThrowAnyException()
        assertRejected("mysql", "plm.demo-mode.enabled" to "true")
    }

    @Test
    fun `실제 prod 프로파일 기동도 H2 주소와 데모 스위치를 DB 접속 전에 거부한다`() {
        fun start(vararg args: String) = SpringApplicationBuilder(CoreItApplication::class.java).profiles("prod").run(*args).close()

        assertThatThrownBy { start("--DB_URL=jdbc:h2:mem:prod", "--DB_USER=sa", "--DB_PASSWORD=x") }.hasStackTraceContaining("MySQL만 허용")
        assertThatThrownBy {
            start("--DB_URL=jdbc:mysql://127.0.0.1:1/none", "--DB_USER=u", "--DB_PASSWORD=x", "--plm.demo-mode.enabled=true")
        }.hasStackTraceContaining("데모 모드와 시드를 켤 수 없습니다")
    }

    private fun env(profile: String, vararg properties: Pair<String, String>) = MockEnvironment().apply {
        setActiveProfiles(profile)
        properties.forEach { (key, value) -> setProperty(key, value) }
    }

    private fun assertRejected(profile: String, vararg properties: Pair<String, String>) {
        assertThatThrownBy { StartupSafetyGuard.verify(env(profile, *properties)) }.isInstanceOf(IllegalStateException::class.java)
    }
}
