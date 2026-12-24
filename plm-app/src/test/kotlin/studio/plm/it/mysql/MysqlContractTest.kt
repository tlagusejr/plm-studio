package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.flywaydb.core.Flyway
import org.junit.jupiter.api.Order
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.http.MediaType
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.post
import studio.plm.PlmStudioApplication
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.user.UserService
import java.sql.DriverManager
import java.sql.SQLException
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

private const val DEDICATED_SCHEMA = "plm_test"

/** 실제 MySQL 8.0의 전용 스키마인지 확인한다. 다른 DB면 테스트를 실패시킨다. */
private fun DataSource.assertDedicatedMysql() = connection.use { c ->
    assertThat(c.metaData.databaseProductName).isEqualTo("MySQL")
    assertThat(c.metaData.databaseProductVersion).startsWith("8.0.")
    assertThat(c.catalog).isEqualTo(DEDICATED_SCHEMA)
}

/** 빈 스키마가 필요하므로 다른 테스트의 컨텍스트가 뜨기 전에 가장 먼저 실행한다. */
@Tag("mysql")
@Order(1)
class MysqlFlywayTest {
    @Test
    fun mysqlFlywayMigrateAndValidate() {
        val url = requireNotNull(System.getenv("DB_URL")) { "DB_URL이 필요합니다." }
        val user = System.getenv("DB_USER")
        val password = System.getenv("DB_PASSWORD")
        DriverManager.getConnection(url, user, password).use { c ->
            // clean은 전용 테스트 스키마에서만 허용한다.
            assertThat(c.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(c.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(c.catalog).isEqualTo(DEDICATED_SCHEMA)
        }
        Flyway.configure().dataSource(url, user, password).cleanDisabled(false).load().clean()

        val applied = start().use { context ->
            val flyway = context.getBean(Flyway::class.java)
            assertThat(flyway.validateWithResult().validationSuccessful).isTrue()
            assertThat(flyway.info().pending()).isEmpty()
            assertSessionLockTimeout(context.getBean(DataSource::class.java))
            flyway.info().applied().map { it.version.version }
        }
        assertThat(applied).contains("202612220100", "202612220200", "202612220201", "202612220202")
        // 같은 DB로 다시 기동해도 Flyway·Hibernate validate를 통과하고 추가 적용이 없다.
        start().use { assertThat(it.getBean(Flyway::class.java).info().applied()).hasSize(applied.size) }
    }

    /** 이전 버전의 범위 데이터를 둔 스키마에 소유자 변경 규칙 열을 더한다. */
    @Test
    fun mysqlPdmOwnerChangeRuleMigratesExistingScopes() {
        val url = requireNotNull(System.getenv("DB_URL")) { "DB_URL이 필요합니다." }
        val user = System.getenv("DB_USER")
        val password = System.getenv("DB_PASSWORD")
        DriverManager.getConnection(url, user, password).use { c ->
            // clean은 전용 테스트 스키마에서만 허용한다.
            assertThat(c.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(c.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(c.catalog).isEqualTo(DEDICATED_SCHEMA)
        }
        fun flyway() = Flyway.configure().dataSource(url, user, password)
            .locations("classpath:db/migration/core", "classpath:db/migration/pms", "classpath:db/migration/pdm")
        flyway().cleanDisabled(false).load().clean()
        flyway().target("202612230019").load().migrate()

        val userId = UUID.randomUUID().toString()
        val scopeId = UUID.randomUUID().toString()
        DriverManager.getConnection(url, user, password).use { c ->
            fun execute(sql: String, vararg values: String) = c.prepareStatement(sql).use { statement ->
                values.forEachIndexed { index, value -> statement.setString(index + 1, value) }
                statement.executeUpdate()
            }
            fun row(columns: String) = c.prepareStatement("select $columns from pdm_scope where id = ?").use { statement ->
                statement.setString(1, scopeId)
                statement.executeQuery().use { rows ->
                    check(rows.next())
                    (1..rows.metaData.columnCount).map { rows.getString(it) }
                }
            }
            execute(
                "insert into core_user values (?, ?, '기존 사용자', 'USER', true, 0, utc_timestamp(6), utc_timestamp(6))",
                userId, "rule-${userId.take(8)}",
            )
            execute(
                "insert into pdm_scope (id, code, name, owner_id, change_seq, version, created_at, updated_at) " +
                    "values (?, ?, '기존 범위', ?, 3, 3, utc_timestamp(6), utc_timestamp(6))",
                scopeId, "RULE-${scopeId.take(8).uppercase()}", userId,
            )
            execute(
                "insert into pdm_scope_member values (?, ?, ?, 'MANAGER', 0, utc_timestamp(6), utc_timestamp(6))",
                UUID.randomUUID().toString(), scopeId, userId,
            )
            val before = row("version, updated_at")

            flyway().load().migrate()

            assertThat(row("owner_change_rule")).containsExactly("MANAGER_AND_OWNER")
            assertThat(row("version, updated_at")).isEqualTo(before)
            assertThatThrownBy { execute("update pdm_scope set owner_change_rule = 'OWNER_ONLY' where id = ?", scopeId) }
                .isInstanceOfSatisfying(SQLException::class.java) { assertThat(it.errorCode).isEqualTo(3819) }
        }
        start().use { assertThat(it.getBean(Flyway::class.java).info().pending()).isEmpty() }
    }

    /** 동시에 여러 물리 커넥션을 열어 모두 5초 한도가 적용됐는지 본다. */
    private fun assertSessionLockTimeout(dataSource: DataSource) {
        val connections = List(3) { dataSource.connection }
        try {
            val sessions = connections.map { c ->
                c.createStatement().use { s ->
                    s.executeQuery("select connection_id(), @@SESSION.innodb_lock_wait_timeout").use { rs -> rs.next(); rs.getLong(1) to rs.getInt(2) }
                }
            }
            assertThat(sessions.map { it.first }).doesNotHaveDuplicates()
            assertThat(sessions.map { it.second }).containsOnly(5)
        } finally {
            connections.forEach { it.close() }
        }
    }

    private fun start(): ConfigurableApplicationContext =
        SpringApplicationBuilder(PlmStudioApplication::class.java).profiles("test", "mysql").run("--server.port=0")
}

/** 실제 빈과 전체 마이그레이션으로 실행한다. W2 구현이 있는 통합 커밋이 기준이다. */
@Tag("mysql")
@SpringBootTest(classes = [PlmStudioApplication::class])
@AutoConfigureMockMvc
@ActiveProfiles("test", "mysql")
@TestPropertySource(properties = ["plm.demo-mode.enabled=true"])
class MysqlUniquenessTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val users: UserService,
    @Autowired private val jdbc: JdbcClient,
    @Autowired private val dataSource: DataSource,
) {
    @Test
    fun mysqlLoginCaseNormalization() {
        dataSource.assertDedicatedMysql()
        val suffix = suffix()
        val created = users.create("Case-$suffix", "대소문자")

        assertThat(created.login).isEqualTo("case-$suffix")
        assertThat(users.findActiveActor("CASE-${suffix.uppercase()}")?.userId).isEqualTo(created.id)
        assertThatThrownBy { users.create("CASE-$suffix", "중복") }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.DUPLICATE) }
        assertThat(jdbc.sql("select login from core_user where lower(login) = ?").param("case-$suffix").query(String::class.java).list())
            .containsExactly("case-$suffix")
    }

    @Test
    fun mysqlProjectCodeAndLoginUniqueRace() {
        dataSource.assertDedicatedMysql()
        val suffix = suffix()

        val loginResults = race("Race-$suffix", "RACE-$suffix") { login ->
            runCatching { users.create(login, "경합") }.fold({ "CREATED" }, { studio.plm.app.web.PersistenceExceptionClassifier.classify(it)?.name ?: (it as PlmException).code.name })
        }
        assertThat(loginResults).containsExactlyInAnyOrder("CREATED", "DUPLICATE")
        assertThat(count("core_user", "login", "race-$suffix")).isEqualTo(1)

        val creator = users.create("owner-$suffix", "생성자").login
        val codeResults = race("npd-$suffix", "NPD-$suffix") { code ->
            mvc.post("/api/v1/projects") {
                header("X-Demo-User", creator)
                contentType = MediaType.APPLICATION_JSON
                content = """{"code":"$code","name":"경합","startDate":"2027-01-01","endDate":"2027-12-31","members":[]}"""
            }.andReturn().response.status
        }
        assertThat(codeResults).containsExactlyInAnyOrder(201, 409)
        assertThat(count("pms_project", "code", "NPD-${suffix.uppercase()}")).isEqualTo(1)
    }

    private fun count(table: String, column: String, value: String): Int =
        jdbc.sql("select count(*) from $table where $column = ?").param(value).query(Int::class.java).single()

    private fun <T> race(first: String, second: String, action: (String) -> T): List<T> {
        val barrier = CyclicBarrier(2)
        val pool = Executors.newFixedThreadPool(2)
        try {
            return listOf(first, second)
                .map { value -> pool.submit(Callable { barrier.await(10, TimeUnit.SECONDS); action(value) }) }
                .map { it.get(30, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
    }

    private fun suffix() = UUID.randomUUID().toString().take(8)
}
