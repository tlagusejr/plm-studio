package studio.plm.it.mysql

import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.servlet.http.Cookie
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import org.springframework.test.web.servlet.put
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.PlmStudioApplication
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.core.auth.AuthService
import studio.plm.core.auth.CoreAuthSession
import studio.plm.core.auth.CoreAuthSessionRepository
import studio.plm.core.auth.CoreUserCredential
import studio.plm.core.auth.CoreUserCredentialRepository
import studio.plm.core.auth.PasswordHasher
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import java.sql.Connection
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

/**
 * 실제 MySQL 8.0에서 V202612230024 스키마, 동시 로그인·폐기, 비활성화 트랜잭션 원자성을 검증한다.
 */
@Tag("mysql")
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=false"])
@AutoConfigureMockMvc
@ActiveProfiles("test", "mysql")
@Import(SqlCaptureConfiguration::class)
class MysqlAuthSessionTest(
    @Autowired private val dataSource: DataSource,
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val mvc: MockMvc,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val users: UserService,
    @Autowired private val authService: AuthService,
    @Autowired private val credentials: CoreUserCredentialRepository,
    @Autowired private val sessions: CoreAuthSessionRepository,
    @Autowired private val capture: SqlCountCapture,
    @Autowired private val tx: TransactionTemplate,
) {
    @BeforeEach
    fun verifyMysql() {
        dataSource.connection.use { conn ->
            assertThat(conn.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(conn.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(conn.catalog).isEqualTo("plm_test")
            assertThat(conn.transactionIsolation).isEqualTo(Connection.TRANSACTION_REPEATABLE_READ)
        }
    }

    private fun uniqueLogin(prefix: String) = "$prefix-${UUID.randomUUID().toString().take(8)}"
    private fun syntheticPassword() = "Mysql" + UUID.randomUUID().toString().replace("-", "").take(10) + "3"

    private fun extractCookie(headers: List<String>, name: String): String =
        headers.single { it.startsWith("$name=") }.substringAfter("$name=").substringBefore(";")

    private fun loginHttp(login: String, password: String): Pair<String, String> {
        val res = mvc.post("/api/v1/auth/login") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("login" to login, "password" to password))
        }.andExpect { status { isOk() } }.andReturn().response
        val cookies = res.getHeaders(HttpHeaders.SET_COOKIE)
        return extractCookie(cookies, AuthCookieSupport.SESSION_COOKIE) to extractCookie(cookies, AuthCookieSupport.CSRF_COOKIE)
    }

    @Test
    fun mysqlAuthMigrationAndInsertWithoutSelect() {
        val applied = jdbc.queryForList(
            "select version from flyway_schema_history where version = '202612230024' and success = 1",
            String::class.java,
        )
        assertThat(applied).containsExactly("202612230024")

        val user = users.create(uniqueLogin("myauth"), "MySQL 인증", SystemRole.USER)
        val now = Instant.now().truncatedTo(ChronoUnit.MICROS)
        val cred = CoreUserCredential(user.id, "h".repeat(60), false, now)
        val session = CoreAuthSession(
            userId = user.id,
            tokenHash = PasswordHasher.sha256Hex(PasswordHasher.generateOpaqueToken()),
            csrfToken = PasswordHasher.generateOpaqueToken(),
            expiresAt = now.plusSeconds(3600),
            createdAt = now,
        )

        val credSql = capture.capture { tx.executeWithoutResult { credentials.saveAndFlush(cred) } }
        assertThat(credSql.selectCount).isZero()
        assertThat(credSql.insertCount).isEqualTo(1)

        val sessionSql = capture.capture { tx.executeWithoutResult { sessions.saveAndFlush(session) } }
        assertThat(sessionSql.selectCount).isZero()
        assertThat(sessionSql.insertCount).isEqualTo(1)
    }

    @Test
    fun mysqlConcurrentLoginsAndPasswordChangeRevokeAllPriorSessions() {
        val login = uniqueLogin("myrace")
        val password = syntheticPassword()
        val user = users.create(login, "동시 로그인", SystemRole.USER)
        authService.ensureCredentialIfAbsent(user.id, password)

        val workers = 4
        val barrier = CyclicBarrier(workers)
        val pool = Executors.newFixedThreadPool(workers)
        val tokens = try {
            List(workers) {
                pool.submit(
                    Callable {
                        barrier.await(10, TimeUnit.SECONDS)
                        loginHttp(login, password)
                    },
                )
            }.map { it.get(30, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }

        assertThat(tokens.map { it.first }.toSet()).hasSize(workers)
        val activeBefore = jdbc.queryForObject(
            "select count(*) from core_auth_session where user_id = ? and revoked_at is null",
            Int::class.java,
            user.id,
        )
        assertThat(activeBefore).isEqualTo(workers)

        // 첫 번째 세션으로 비밀번호 변경 시 기존 4개 세션 모두 폐기되고 새 회전 세션 1개만 남는다.
        val (firstToken, firstCsrf) = tokens.first()
        val nextPassword = syntheticPassword()
        val changeRes = mvc.put("/api/v1/auth/password") {
            cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, firstToken))
            header(AuthCookieSupport.CSRF_HEADER, firstCsrf)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("currentPassword" to password, "newPassword" to nextPassword))
        }.andExpect { status { isOk() } }.andReturn().response

        val rotatedToken = extractCookie(changeRes.getHeaders(HttpHeaders.SET_COOKIE), AuthCookieSupport.SESSION_COOKIE)
        tokens.forEach { (oldToken, _) ->
            mvc.get("/api/v1/me") { cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, oldToken)) }.andExpect {
                status { isUnauthorized() }
            }
        }
        mvc.get("/api/v1/me") { cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, rotatedToken)) }.andExpect {
            status { isOk() }
        }
        val activeAfter = jdbc.queryForObject(
            "select count(*) from core_auth_session where user_id = ? and revoked_at is null",
            Int::class.java,
            user.id,
        )
        assertThat(activeAfter).isEqualTo(1)
    }

    @Test
    fun mysqlDeactivationAtomicallyRevokesActiveSessionsEvenDuringConcurrentLogin() {
        val adminLogin = uniqueLogin("myadm")
        val adminPassword = syntheticPassword()
        val admin = users.create(adminLogin, "MySQL 관리자", SystemRole.ADMIN)
        authService.ensureCredentialIfAbsent(admin.id, adminPassword)
        val (adminToken, adminCsrf) = loginHttp(adminLogin, adminPassword)

        repeat(5) { round ->
            val targetLogin = uniqueLogin("mydeact-$round")
            val targetPassword = syntheticPassword()
            val target = users.create(targetLogin, "비활성 대상 $round", SystemRole.USER)
            authService.ensureCredentialIfAbsent(target.id, targetPassword)
            val (existingToken, _) = loginHttp(targetLogin, targetPassword)

            val barrier = CyclicBarrier(2)
            val pool = Executors.newFixedThreadPool(2)
            val (deactivateStatus, concurrentLoginStatus) = try {
                val deactivateFuture = pool.submit(
                    Callable {
                        barrier.await(10, TimeUnit.SECONDS)
                        mvc.put("/api/v1/admin/users/${target.id}/active") {
                            cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, adminToken))
                            header(AuthCookieSupport.CSRF_HEADER, adminCsrf)
                            header(HttpHeaders.IF_MATCH, "\"0\"")
                            contentType = MediaType.APPLICATION_JSON
                            content = """{"active":false}"""
                        }.andReturn().response.status
                    },
                )
                val loginFuture = pool.submit(
                    Callable {
                        barrier.await(10, TimeUnit.SECONDS)
                        mvc.post("/api/v1/auth/login") {
                            contentType = MediaType.APPLICATION_JSON
                            content = mapper.writeValueAsString(mapOf("login" to targetLogin, "password" to targetPassword))
                        }.andReturn().response.status
                    },
                )
                deactivateFuture.get(30, TimeUnit.SECONDS) to loginFuture.get(30, TimeUnit.SECONDS)
            } finally {
                pool.shutdownNow()
            }

            assertThat(deactivateStatus).describedAs("round $round").isEqualTo(200)
            assertThat(concurrentLoginStatus).describedAs("round $round").isIn(200, 401)

            // 비활성화가 커밋된 뒤에는 기존 세션이든 직전 동시 로그인 세션이든 활성 세션이 0건이어야 한다.
            val remainingActive = jdbc.queryForObject(
                "select count(*) from core_auth_session where user_id = ? and revoked_at is null",
                Int::class.java,
                target.id,
            )
            assertThat(remainingActive).describedAs("round $round active sessions must be 0 after deactivation").isZero()

            mvc.get("/api/v1/me") { cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, existingToken)) }.andExpect {
                status { isUnauthorized() }
            }
        }
    }
}
