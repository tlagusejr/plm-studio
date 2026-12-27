package studio.plm.it.core

import jakarta.persistence.EntityManagerFactory
import org.assertj.core.api.Assertions.assertThat
import org.flywaydb.core.Flyway
import org.hamcrest.Matchers.matchesPattern
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.WebApplicationType
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.context.ApplicationContext
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.orm.jpa.support.OpenEntityManagerInViewInterceptor
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import studio.plm.app.config.DemoModeProperties
import studio.plm.core.time.BusinessCalendar
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import java.nio.file.Path
import java.time.Clock
import java.time.ZoneOffset

@CoreIntegrationTest
class DefaultsAndSchemaTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val context: ApplicationContext,
    @Autowired private val jdbc: JdbcClient,
    @Autowired private val users: UserService,
) {
    @Test
    fun `빈 DB에 Flyway를 적용하고 Hibernate validate를 통과한다`() {
        val flyway = context.getBean(Flyway::class.java)
        assertThat(flyway.validateWithResult().validationSuccessful).isTrue()
        assertThat(flyway.configuration.isOutOfOrder).isFalse()
        assertThat(flyway.info().applied().map { it.version.version }).containsExactly("202612220100", "202612230024", "202612230025", "202612230026", "202612230027", "202612230028", "202612230029")
        assertThat(context.environment.getProperty("spring.jpa.hibernate.ddl-auto")).isEqualTo("validate")
        assertThat(context.getBean(EntityManagerFactory::class.java).metamodel.entities).hasSize(18)

        val nullable = jdbc.sql(
            "select column_name, is_nullable from information_schema.columns where table_name = 'core_file_meta' and column_name in ('mime_type', 'storage_key')",
        ).query { rs, _ -> rs.getString(1) to rs.getString(2) }.list()
        assertThat(nullable).containsExactlyInAnyOrder("mime_type" to "YES", "storage_key" to "YES")
        listOf("core_audit_log", "core_baseline", "core_baseline_item").forEach { table ->
            val versions = jdbc.sql("select count(*) from information_schema.columns where table_name = ? and column_name = 'version'")
                .param(table).query(Int::class.java).single()
            assertThat(versions).describedAs(table).isZero()
        }
    }

    @Test
    fun `파일 DB로 재기동해도 마이그레이션을 다시 적용하지 않고 데이터가 남는다`(@TempDir dir: Path) {
        fun start() = SpringApplicationBuilder(CoreItApplication::class.java).web(WebApplicationType.SERVLET).profiles("test").run(
            "--server.port=0",
            "--spring.flyway.locations=classpath:db/migration/core",
            "--spring.datasource.url=jdbc:h2:file:${dir.resolve("plm").toString().replace('\\', '/')};MODE=MySQL;DATABASE_TO_LOWER=TRUE",
            "--logging.level.root=WARN",
        )
        start().use { it.getBean(UserService::class.java).create("restart-user", "재기동", SystemRole.USER) }
        start().use {
            assertThat(it.getBean(Flyway::class.java).info().applied()).hasSize(7)
            assertThat(it.getBean(UserService::class.java).findByLogin("restart-user")).isNotNull()
        }
    }

    @Test
    fun `기본 설정에서 데모·시드·리셋·H2 콘솔·OSIV가 꺼져 있다`() {
        assertThat(context.getBean(DemoModeProperties::class.java)).isEqualTo(DemoModeProperties(enabled = false, seed = false))
        assertThat(users.listActive()).isEmpty()
        assertThat(context.getBeanProvider(OpenEntityManagerInViewInterceptor::class.java).ifAvailable).isNull()

        mvc.get("/api/v1/demo/users").andExpect { status { isNotFound() }; jsonPath("$.code") { value("NOT_FOUND") } }
        mvc.get("/h2-console").andExpect { status { isNotFound() }; jsonPath("$.code") { value("NOT_FOUND") } }
        listOf("/api/v1/demo/reset", "/api/v1/projects", "/api/v1/unknown").forEach { path ->
            mvc.get(path) { header("X-Demo-User", "admin") }.andExpect { status { isUnauthorized() } }
        }
    }

    @Test
    fun `데모가 꺼지면 헤더가 있어도 보호 API는 401이다`() {
        users.create("real-user", "실사용자")
        mvc.get("/api/v1/me") { header("X-Demo-User", "real-user") }.andExpect {
            status { isUnauthorized() }
            header { string("X-Trace-Id", matchesPattern("[0-9a-f-]{36}")) }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
            jsonPath("$.traceId") { isNotEmpty() }
            jsonPath("$.violations") { isArray() }
        }
    }

    @Test
    fun `기록 시계는 UTC이고 업무 시간대 기본값은 서울이다`() {
        assertThat(context.getBean(Clock::class.java).zone).isEqualTo(ZoneOffset.UTC)
        assertThat(context.getBean(BusinessCalendar::class.java).zoneId.id).isEqualTo("Asia/Seoul")
        assertThat(context.environment.getProperty("spring.jpa.properties.hibernate.jdbc.time_zone")).isEqualTo("UTC")
    }
}
