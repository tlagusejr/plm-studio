package studio.plm.it.auth

import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.servlet.http.Cookie
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatCode
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.WebApplicationType
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.mock.env.MockEnvironment
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import org.springframework.test.web.servlet.put
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.config.StartupSafetyGuard
import studio.plm.core.auth.AuthService
import studio.plm.core.auth.BootstrapAdminRunner
import studio.plm.core.auth.CoreAuthSession
import studio.plm.core.auth.CoreAuthSessionRepository
import studio.plm.core.auth.CoreUserCredential
import studio.plm.core.auth.CoreUserCredentialRepository
import studio.plm.core.auth.PasswordHasher
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserAdminService
import studio.plm.core.user.UserService
import studio.plm.it.core.CoreIntegrationTest
import studio.plm.it.core.CoreItApplication
import java.time.Clock
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit
import java.util.UUID

/**
 * 실제 로그인 인증(BCrypt·HttpOnly 세션 쿠키·CSRF·잠금·세션 즉시 폐기·부트스트랩·demo=false 401 유지) 통합 테스트.
 * DefaultsAndSchemaTest의 빈 DB 기대와 컨텍스트를 분리하기 위해 별도 테스트 속성을 지정한다.
 */
@CoreIntegrationTest
@TestPropertySource(properties = ["plm.auth.session-ttl-hours=12"])
class AuthHttpTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val users: UserService,
    @Autowired private val userAdmin: UserAdminService,
    @Autowired private val authService: AuthService,
    @Autowired private val credentials: CoreUserCredentialRepository,
    @Autowired private val sessions: CoreAuthSessionRepository,
    @Autowired private val jdbc: JdbcClient,
    @Autowired private val capture: SqlCountCapture,
    @Autowired private val tx: TransactionTemplate,
    @Autowired private val clock: Clock,
) {
    private data class SessionCookies(val sessionToken: String, val csrfToken: String, val rawSetCookies: List<String>) {
        fun sessionCookie() = Cookie(AuthCookieSupport.SESSION_COOKIE, sessionToken)
    }

    private fun uniqueLogin(prefix: String = "u") = "$prefix-${UUID.randomUUID().toString().take(8)}"

    private fun syntheticPassword() = "Plm" + UUID.randomUUID().toString().replace("-", "").take(10) + "7"

    private fun createUserWithPassword(
        prefix: String = "user",
        role: SystemRole = SystemRole.USER,
        mustChangePassword: Boolean = false,
    ): Triple<String, String, String> {
        val login = uniqueLogin(prefix)
        val rawPassword = syntheticPassword()
        val view = users.create(login, "테스트 $prefix", role)
        authService.ensureCredentialIfAbsent(view.id, rawPassword, mustChangePassword)
        return Triple(view.id, login, rawPassword)
    }

    private fun login(login: String, password: String): SessionCookies {
        val result = mvc.post("/api/v1/auth/login") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("login" to login, "password" to password))
        }.andExpect { status { isOk() } }.andReturn()
        val setCookies = result.response.getHeaders(HttpHeaders.SET_COOKIE)
        val sessionToken = extractCookieValue(setCookies, AuthCookieSupport.SESSION_COOKIE)
        val csrfToken = extractCookieValue(setCookies, AuthCookieSupport.CSRF_COOKIE)
        return SessionCookies(sessionToken, csrfToken, setCookies)
    }

    private fun extractCookieValue(headers: List<String>, name: String): String {
        val header = headers.single { it.startsWith("$name=") }
        return header.substringAfter("$name=").substringBefore(";")
    }

    @Test
    fun `demo=false에서 공개 경로와 보호 경로의 기본 계약을 유지한다`() {
        mvc.get("/api/v1/auth/mode").andExpect {
            status { isOk() }
            jsonPath("$.demoEnabled") { value(false) }
            jsonPath("$.passwordLoginEnabled") { value(true) }
        }
        mvc.get("/api/v1/demo/users").andExpect {
            status { isNotFound() }
            jsonPath("$.code") { value("NOT_FOUND") }
        }
        listOf("/api/v1/me", "/api/v1/auth/me", "/api/v1/projects", "/api/v1/admin/users", "/api/v1/demo/reset", "/api/v1/unknown").forEach { path ->
            mvc.get(path) { header("X-Demo-User", "admin") }.andExpect {
                status { isUnauthorized() }
                jsonPath("$.code") { value("UNAUTHENTICATED") }
            }
        }
    }

    @Test
    fun `로그인 성공 시 HttpOnly 세션과 CSRF 쿠키를 발급하고 DB에는 토큰 해시만 저장한다`() {
        val (userId, login, password) = createUserWithPassword("ok", SystemRole.USER)

        val cookies = login(login, password)
        val sessionHeader = cookies.rawSetCookies.single { it.startsWith("${AuthCookieSupport.SESSION_COOKIE}=") }
        val csrfHeader = cookies.rawSetCookies.single { it.startsWith("${AuthCookieSupport.CSRF_COOKIE}=") }

        assertThat(sessionHeader).contains("HttpOnly").contains("SameSite=Lax").contains("Path=/")
        assertThat(sessionHeader).doesNotContain("Secure")
        assertThat(csrfHeader).doesNotContain("HttpOnly").contains("SameSite=Lax").contains("Path=/")

        val storedHashes = jdbc.sql("select token_hash from core_auth_session where user_id = ?")
            .param(userId).query(String::class.java).list()
        assertThat(storedHashes).containsExactly(PasswordHasher.sha256Hex(cookies.sessionToken))
        assertThat(storedHashes.single()).isNotEqualTo(cookies.sessionToken)

        mvc.get("/api/v1/auth/me") { cookie(cookies.sessionCookie()) }.andExpect {
            status { isOk() }
            jsonPath("$.id") { value(userId) }
            jsonPath("$.login") { value(login) }
            jsonPath("$.authMode") { value("SESSION") }
            jsonPath("$.mustChangePassword") { value(false) }
        }
        mvc.get("/api/v1/me") { cookie(cookies.sessionCookie()) }.andExpect {
            status { isOk() }
            jsonPath("$.id") { value(userId) }
        }
    }

    @Test
    fun `미존재·비밀번호 불일치·비활성 계정은 동일한 메시지와 401을 반환한다`() {
        val (adminId, _, _) = createUserWithPassword("adm-msg", SystemRole.ADMIN)
        val (activeId, activeLogin, activePassword) = createUserWithPassword("act-msg")
        val (inactiveId, inactiveLogin, inactivePassword) = createUserWithPassword("inact-msg")
        val adminActor = users.findActiveActor(jdbc.sql("select login from core_user where id = ?").param(adminId).query(String::class.java).single())!!
        userAdmin.changeActive(adminActor, inactiveId, 0L, false)

        val messages = listOf(
            "nobody-${UUID.randomUUID()}" to syntheticPassword(),
            activeLogin to "${activePassword}wrong",
            inactiveLogin to inactivePassword,
        ).map { (id, pw) ->
            val resp = mvc.post("/api/v1/auth/login") {
                contentType = MediaType.APPLICATION_JSON
                content = mapper.writeValueAsString(mapOf("login" to id, "password" to pw))
            }.andExpect {
                status { isUnauthorized() }
                jsonPath("$.code") { value("UNAUTHENTICATED") }
            }.andReturn().response.contentAsString
            mapper.readTree(resp)["message"].asText()
        }

        assertThat(messages.toSet()).containsExactly(AuthService.INVALID_CREDENTIALS_MESSAGE)
        assertThat(activeId).isNotBlank()
    }

    @Test
    fun `로그인 5회 연속 실패 시 15분 잠금이 적용되고 잠금 해제 후 성공하면 실패 횟수가 초기화된다`() {
        val (userId, login, password) = createUserWithPassword("lock")
        val wrongPassword = "${password}x"

        repeat(5) {
            mvc.post("/api/v1/auth/login") {
                contentType = MediaType.APPLICATION_JSON
                content = mapper.writeValueAsString(mapOf("login" to login, "password" to wrongPassword))
            }.andExpect {
                status { isUnauthorized() }
                jsonPath("$.code") { value("UNAUTHENTICATED") }
            }
        }

        val now = clock.instant()
        val failedCount = jdbc.sql("select failed_attempts from core_user_credential where user_id = ?").param(userId).query(Int::class.java).single()
        val lockedUntil = jdbc.sql("select locked_until from core_user_credential where user_id = ?")
            .param(userId).query(LocalDateTime::class.java).single().toInstant(ZoneOffset.UTC)
        assertThat(failedCount).isEqualTo(5)
        assertThat(lockedUntil).isAfter(now.plus(14, ChronoUnit.MINUTES))

        // 잠금 중에는 올바른 비밀번호도 일반 실패와 완전히 동일한 401 메시지로 거부하고 감사 로그에만 잠금 사유를 남긴다.
        mvc.post("/api/v1/auth/login") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("login" to login, "password" to password))
        }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
            jsonPath("$.message") { value(AuthService.INVALID_CREDENTIALS_MESSAGE) }
        }
        val lockedAudits = jdbc.sql("select after_state from core_audit_log where action = ? and subject_id = ?")
            .param(AuthService.ACTION_LOGIN_FAILED)
            .param(userId)
            .query(String::class.java)
            .list()
        assertThat(lockedAudits).anyMatch { it.contains("ACCOUNT_LOCKED") }

        // 잠금 시각이 지나면 올바른 비밀번호로 로그인되며 failed_attempts가 0으로 초기화된다.
        jdbc.sql("update core_user_credential set locked_until = ? where user_id = ?")
            .param(LocalDateTime.ofInstant(now.minus(1, ChronoUnit.MINUTES), ZoneOffset.UTC))
            .param(userId)
            .update()

        login(login, password)
        val afterReset = jdbc.sql("select failed_attempts from core_user_credential where user_id = ?").param(userId).query(Int::class.java).single()
        assertThat(afterReset).isZero()
    }

    @Test
    fun `만료되거나 폐기된 세션은 401을 반환한다`() {
        val (_, login, password) = createUserWithPassword("exp")
        val expiredSession = login(login, password)
        val revokedSession = login(login, password)

        val now = clock.instant()
        jdbc.sql("update core_auth_session set expires_at = ? where token_hash = ?")
            .param(LocalDateTime.ofInstant(now.minus(1, ChronoUnit.MINUTES), ZoneOffset.UTC))
            .param(PasswordHasher.sha256Hex(expiredSession.sessionToken))
            .update()
        jdbc.sql("update core_auth_session set revoked_at = ? where token_hash = ?")
            .param(LocalDateTime.ofInstant(now.minus(1, ChronoUnit.SECONDS), ZoneOffset.UTC))
            .param(PasswordHasher.sha256Hex(revokedSession.sessionToken))
            .update()

        mvc.get("/api/v1/me") { cookie(expiredSession.sessionCookie()) }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
        mvc.get("/api/v1/me") { cookie(revokedSession.sessionCookie()) }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
    }

    @Test
    fun `세션 쿠키 쓰기 요청은 CSRF 누락·불일치 시 403이고 일치 시 통과한다`() {
        val (_, adminLogin, adminPassword) = createUserWithPassword("csrf-adm", SystemRole.ADMIN)
        val cookies = login(adminLogin, adminPassword)
        val createBody = mapper.writeValueAsString(mapOf("login" to uniqueLogin("new"), "displayName" to "신규", "systemRole" to "USER"))

        mvc.post("/api/v1/admin/users") {
            cookie(cookies.sessionCookie())
            contentType = MediaType.APPLICATION_JSON
            content = createBody
        }.andExpect {
            status { isForbidden() }
            jsonPath("$.code") { value("FORBIDDEN") }
        }

        mvc.post("/api/v1/admin/users") {
            cookie(cookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, "wrong-csrf-token")
            contentType = MediaType.APPLICATION_JSON
            content = createBody
        }.andExpect {
            status { isForbidden() }
            jsonPath("$.code") { value("FORBIDDEN") }
        }

        mvc.post("/api/v1/admin/users") {
            cookie(cookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, cookies.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = createBody
        }.andExpect {
            status { isCreated() }
        }
    }

    @Test
    fun `로그아웃은 204와 함께 쿠키를 비우고 세션을 즉시 폐기한다`() {
        val (_, login, password) = createUserWithPassword("logout")
        val cookies = login(login, password)

        // 활성 세션 로그아웃 시 CSRF 누락은 403이다.
        mvc.post("/api/v1/auth/logout") {
            cookie(cookies.sessionCookie())
        }.andExpect {
            status { isForbidden() }
            jsonPath("$.code") { value("FORBIDDEN") }
        }

        val logoutSql = capture.capture {
            val logoutRes = mvc.post("/api/v1/auth/logout") {
                cookie(cookies.sessionCookie())
                header(AuthCookieSupport.CSRF_HEADER, cookies.csrfToken)
            }.andExpect {
                status { isNoContent() }
            }.andReturn().response

            val cleared = logoutRes.getHeaders(HttpHeaders.SET_COOKIE)
            assertThat(cleared.single { it.startsWith("${AuthCookieSupport.SESSION_COOKIE}=") }).contains("Max-Age=0")
            assertThat(cleared.single { it.startsWith("${AuthCookieSupport.CSRF_COOKIE}=") }).contains("Max-Age=0")
        }
        val writeTx = logoutSql.transactions().last()
        val userLockIdx = writeTx.indexOfFirst { it.isForUpdate && it.touches("core_user") }
        val sessionUpdateIdx = writeTx.indexOfFirst { it.isUpdate && it.touches("core_auth_session") }
        assertThat(userLockIdx).describedAs("로그아웃 쓰기 트랜잭션은 core_user를 먼저 잠가야 한다").isGreaterThanOrEqualTo(0)
        assertThat(sessionUpdateIdx).isGreaterThan(userLockIdx)

        mvc.get("/api/v1/auth/me") { cookie(cookies.sessionCookie()) }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }

        // 쿠키 없는 로그아웃도 멱등하게 204다.
        mvc.post("/api/v1/auth/logout").andExpect { status { isNoContent() } }
    }

    @Test
    fun `비밀번호 변경 시 기존 세션은 즉시 401이 되고 새 비밀번호와 회전된 세션만 유효하다`() {
        val (userId, login, oldPassword) = createUserWithPassword("pwchg", mustChangePassword = true)
        val firstSession = login(login, oldPassword)
        val secondSession = login(login, oldPassword)
        val newPassword = syntheticPassword()

        // 정책 미달 비밀번호는 400이다.
        mvc.put("/api/v1/auth/password") {
            cookie(firstSession.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, firstSession.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("currentPassword" to oldPassword, "newPassword" to "short1"))
        }.andExpect { status { isBadRequest() }; jsonPath("$.code") { value("INVALID_INPUT") } }

        val changedRes = mvc.put("/api/v1/auth/password") {
            cookie(firstSession.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, firstSession.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("currentPassword" to oldPassword, "newPassword" to newPassword))
        }.andExpect {
            status { isOk() }
            jsonPath("$.mustChangePassword") { value(false) }
        }.andReturn().response

        // 기존 두 세션 모두 즉시 401이다.
        mvc.get("/api/v1/me") { cookie(firstSession.sessionCookie()) }.andExpect { status { isUnauthorized() } }
        mvc.get("/api/v1/me") { cookie(secondSession.sessionCookie()) }.andExpect { status { isUnauthorized() } }

        // 회전된 새 쿠키는 유효하다.
        val rotatedToken = extractCookieValue(changedRes.getHeaders(HttpHeaders.SET_COOKIE), AuthCookieSupport.SESSION_COOKIE)
        assertThat(rotatedToken).isNotEqualTo(firstSession.sessionToken)
        mvc.get("/api/v1/auth/me") { cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, rotatedToken)) }.andExpect {
            status { isOk() }
            jsonPath("$.mustChangePassword") { value(false) }
        }

        // 이전 비밀번호로는 로그인 불가, 새 비밀번호로는 로그인 가능.
        mvc.post("/api/v1/auth/login") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("login" to login, "password" to oldPassword))
        }.andExpect { status { isUnauthorized() } }

        login(login, newPassword)

        // 감사 로그에 비밀번호 원문·해시·토큰이 남지 않는다.
        val auditRows = jdbc.sql("select action, before_state, after_state from core_audit_log where scope_id = 'AUTH' and subject_id = ?")
            .param(userId)
            .query { rs, _ -> Triple(rs.getString(1), rs.getString(2), rs.getString(3)) }
            .list()
        assertThat(auditRows.map { it.first }).contains(AuthService.ACTION_LOGIN_SUCCESS, AuthService.ACTION_PASSWORD_CHANGED)
        val combined = auditRows.joinToString("\n")
        assertThat(combined).doesNotContain(oldPassword).doesNotContain(newPassword).doesNotContain("\$2a\$").doesNotContain(firstSession.sessionToken)
    }

    @Test
    fun `관리자가 사용자를 비활성화하면 활성 세션이 동일 트랜잭션에서 즉시 폐기되고 401이 된다`() {
        val (_, adminLogin, adminPassword) = createUserWithPassword("deact-adm", SystemRole.ADMIN)
        val (targetId, targetLogin, targetPassword) = createUserWithPassword("deact-usr", SystemRole.USER)
        val adminCookies = login(adminLogin, adminPassword)
        val targetCookies = login(targetLogin, targetPassword)

        mvc.put("/api/v1/admin/users/$targetId/active") {
            cookie(adminCookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, adminCookies.csrfToken)
            header(HttpHeaders.IF_MATCH, "\"0\"")
            contentType = MediaType.APPLICATION_JSON
            content = """{"active":false}"""
        }.andExpect { status { isOk() } }

        val activeSessions = jdbc.sql("select count(*) from core_auth_session where user_id = ? and revoked_at is null")
            .param(targetId).query(Int::class.java).single()
        assertThat(activeSessions).isZero()

        mvc.get("/api/v1/me") { cookie(targetCookies.sessionCookie()) }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
    }

    @Test
    fun `관리자 비밀번호 초기화는 ADMIN만 가능하며 기존 세션을 폐기하고 mustChangePassword를 켠다`() {
        val (_, adminLogin, adminPassword) = createUserWithPassword("rst-adm", SystemRole.ADMIN)
        val (targetId, targetLogin, targetPassword) = createUserWithPassword("rst-usr", SystemRole.USER)
        val adminCookies = login(adminLogin, adminPassword)
        val targetCookies = login(targetLogin, targetPassword)
        val resetPassword = syntheticPassword()

        // 일반 사용자는 403이다.
        mvc.post("/api/v1/admin/users/$targetId/password-reset") {
            cookie(targetCookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, targetCookies.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("newPassword" to resetPassword))
        }.andExpect {
            status { isForbidden() }
            jsonPath("$.code") { value("FORBIDDEN") }
        }

        // ADMIN은 204로 초기화하며 기존 세션이 즉시 폐기된다.
        mvc.post("/api/v1/admin/users/$targetId/password-reset") {
            cookie(adminCookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, adminCookies.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("newPassword" to resetPassword))
        }.andExpect { status { isNoContent() } }

        mvc.get("/api/v1/me") { cookie(targetCookies.sessionCookie()) }.andExpect { status { isUnauthorized() } }

        val relogin = login(targetLogin, resetPassword)
        mvc.get("/api/v1/auth/me") { cookie(relogin.sessionCookie()) }.andExpect {
            status { isOk() }
            jsonPath("$.mustChangePassword") { value(true) }
        }

        val resetAudits = jdbc.sql("select after_state from core_audit_log where action = ? and subject_id = ?")
            .param(AuthService.ACTION_PASSWORD_RESET)
            .param(targetId)
            .query(String::class.java)
            .list()
        assertThat(resetAudits).hasSize(1)
        assertThat(resetAudits.single()).doesNotContain(resetPassword)
    }

    @Test
    fun `CoreUserCredential과 CoreAuthSession 신규 저장은 SELECT 없이 INSERT 1건이다`() {
        val user = users.create(uniqueLogin("ins"), "삽입검사", SystemRole.USER)
        val now = Instant.now().truncatedTo(ChronoUnit.MICROS)
        val cred = CoreUserCredential(user.id, "h".repeat(60), false, now)
        val session = CoreAuthSession(user.id, PasswordHasher.sha256Hex(PasswordHasher.generateOpaqueToken()), PasswordHasher.generateOpaqueToken(), now.plusSeconds(3600), now)

        val credSql = capture.capture { tx.executeWithoutResult { credentials.saveAndFlush(cred) } }
        assertThat(credSql.selectCount).describedAs(credSql.toString()).isZero()
        assertThat(credSql.insertCount).describedAs(credSql.toString()).isEqualTo(1)

        val sessionSql = capture.capture { tx.executeWithoutResult { sessions.saveAndFlush(session) } }
        assertThat(sessionSql.selectCount).describedAs(sessionSql.toString()).isZero()
        assertThat(sessionSql.insertCount).describedAs(sessionSql.toString()).isEqualTo(1)
    }

    @Test
    fun `BootstrapAdminRunner는 활성 ADMIN이 0명일 때만 1회 초기 관리자를 생성한다`() {
        val bootLogin = uniqueLogin("bootadmin")
        val bootPassword = syntheticPassword()
        val dbName = "boot-${UUID.randomUUID()}"

        SpringApplicationBuilder(CoreItApplication::class.java)
            .web(WebApplicationType.NONE)
            .profiles("test")
            .run(
                "--spring.flyway.locations=classpath:db/migration/core",
                "--spring.datasource.url=jdbc:h2:mem:$dbName;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "--plm.auth.bootstrap-admin-login=$bootLogin",
                "--plm.auth.bootstrap-admin-password=$bootPassword",
                "--logging.level.root=WARN",
            ).use { ctx ->
                val bootUsers = ctx.getBean(UserService::class.java)
                val bootAuth = ctx.getBean(AuthService::class.java)
                val runner = ctx.getBean(BootstrapAdminRunner::class.java)

                val created = bootUsers.findByLogin(bootLogin)
                assertThat(created).isNotNull()
                assertThat(created!!.systemRole).isEqualTo(SystemRole.ADMIN)
                assertThat(bootAuth.mustChangePassword(created.id)).isTrue()

                // 활성 ADMIN이 이미 있으므로 재호출해도 추가 생성하지 않는다.
                assertThat(runner.bootstrapIfNeeded()).isFalse()
                val loginResult = bootAuth.login(bootLogin, bootPassword)
                assertThat(loginResult.mustChangePassword).isTrue()
            }
    }

    @Test
    fun `StartupSafetyGuard는 prod에서 BCrypt strength 10 미만을 거부한다`() {
        fun prodEnv(vararg props: Pair<String, String>) = MockEnvironment().apply {
            setActiveProfiles("prod")
            setProperty("spring.datasource.url", "jdbc:mysql://db/plm")
            props.forEach { (k, v) -> setProperty(k, v) }
        }

        assertThatCode { StartupSafetyGuard.verify(prodEnv("plm.auth.bcrypt-strength" to "10", "plm.auth.cookie-secure" to "true")) }
            .doesNotThrowAnyException()
        assertThatCode { StartupSafetyGuard.verify(prodEnv("plm.auth.bcrypt-strength" to "12")) }.doesNotThrowAnyException()
        assertThatThrownBy { StartupSafetyGuard.verify(prodEnv("plm.auth.bcrypt-strength" to "9")) }
            .isInstanceOf(IllegalStateException::class.java)
            .hasMessageContaining("BCrypt strength")
        assertThatThrownBy { StartupSafetyGuard.verify(prodEnv("plm.auth.bcrypt-strength" to "4")) }
            .isInstanceOf(IllegalStateException::class.java)
            .hasMessageContaining("BCrypt strength")
        assertThatThrownBy { StartupSafetyGuard.verify(prodEnv("plm.auth.cookie-secure" to "false")) }
            .isInstanceOf(IllegalStateException::class.java)
            .hasMessageContaining("cookie-secure")
    }

    @Test
    fun `UTF-8 72바이트 비밀번호는 허용하고 73바이트 이상은 변경·초기화·생성에서 400이며 로그인은 401이다`() {
        val (_, adminLogin, adminPassword) = createUserWithPassword("b72-adm", SystemRole.ADMIN)
        val (targetId, targetLogin, targetPassword) = createUserWithPassword("b72-usr", SystemRole.USER)
        val adminCookies = login(adminLogin, adminPassword)
        val targetCookies = login(targetLogin, targetPassword)

        val ascii72 = "a".repeat(70) + "1b"
        val ascii73 = "a".repeat(71) + "1b"
        val korean72 = "가".repeat(22) + "ab1234" // 66 + 6 = 72 bytes
        val korean73 = "가".repeat(23) + "ab12" // 69 + 4 = 73 bytes
        assertThat(ascii72.toByteArray(Charsets.UTF_8)).hasSize(72)
        assertThat(ascii73.toByteArray(Charsets.UTF_8)).hasSize(73)
        assertThat(korean72.toByteArray(Charsets.UTF_8)).hasSize(72)
        assertThat(korean73.toByteArray(Charsets.UTF_8)).hasSize(73)

        // 73바이트 이상은 비밀번호 변경·관리자 초기화·관리자 사용자 생성 모두 400 INVALID_INPUT(500 금지).
        listOf(ascii73, korean73).forEach { tooLong ->
            mvc.put("/api/v1/auth/password") {
                cookie(targetCookies.sessionCookie())
                header(AuthCookieSupport.CSRF_HEADER, targetCookies.csrfToken)
                contentType = MediaType.APPLICATION_JSON
                content = mapper.writeValueAsString(mapOf("currentPassword" to targetPassword, "newPassword" to tooLong))
            }.andExpect {
                status { isBadRequest() }
                jsonPath("$.code") { value("INVALID_INPUT") }
            }

            mvc.post("/api/v1/admin/users/$targetId/password-reset") {
                cookie(adminCookies.sessionCookie())
                header(AuthCookieSupport.CSRF_HEADER, adminCookies.csrfToken)
                contentType = MediaType.APPLICATION_JSON
                content = mapper.writeValueAsString(mapOf("newPassword" to tooLong))
            }.andExpect {
                status { isBadRequest() }
                jsonPath("$.code") { value("INVALID_INPUT") }
            }

            mvc.post("/api/v1/admin/users") {
                cookie(adminCookies.sessionCookie())
                header(AuthCookieSupport.CSRF_HEADER, adminCookies.csrfToken)
                contentType = MediaType.APPLICATION_JSON
                content = mapper.writeValueAsString(
                    mapOf("login" to uniqueLogin("badpw"), "displayName" to "긴비번", "systemRole" to "USER", "initialPassword" to tooLong),
                )
            }.andExpect {
                status { isBadRequest() }
                jsonPath("$.code") { value("INVALID_INPUT") }
            }

            // 로그인 시에도 73바이트 이상 입력이 500이 아니라 401이다.
            mvc.post("/api/v1/auth/login") {
                contentType = MediaType.APPLICATION_JSON
                content = mapper.writeValueAsString(mapOf("login" to targetLogin, "password" to tooLong))
            }.andExpect {
                status { isUnauthorized() }
                jsonPath("$.code") { value("UNAUTHENTICATED") }
            }
        }

        // 정확히 72바이트(영문 및 한글 포함)는 정상 허용된다.
        val changeRes = mvc.put("/api/v1/auth/password") {
            cookie(targetCookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, targetCookies.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("currentPassword" to targetPassword, "newPassword" to korean72))
        }.andExpect { status { isOk() } }.andReturn().response
        assertThat(changeRes.getHeaders(HttpHeaders.SET_COOKIE)).isNotEmpty()
        login(targetLogin, korean72)

        mvc.post("/api/v1/admin/users/$targetId/password-reset") {
            cookie(adminCookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, adminCookies.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("newPassword" to ascii72))
        }.andExpect { status { isNoContent() } }
        login(targetLogin, ascii72)
    }

    @Test
    fun `인증된 사용자만 GET auth users로 활성 후보를 조회하고 관리자는 초기 비밀번호로 새 사용자를 생성할 수 있다`() {
        val (_, adminLogin, adminPassword) = createUserWithPassword("usr-adm", SystemRole.ADMIN)
        val adminCookies = login(adminLogin, adminPassword)

        // 미인증 요청은 401, /demo/users는 demo=false에서 여전히 404다.
        mvc.get("/api/v1/auth/users").andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
        mvc.get("/api/v1/demo/users").andExpect {
            status { isNotFound() }
            jsonPath("$.code") { value("NOT_FOUND") }
        }

        // 초기 비밀번호로 새 사용자를 생성하면 즉시 로그인되고 mustChangePassword=true다.
        val newLogin = uniqueLogin("initpw")
        val initialPassword = syntheticPassword()
        val createdBody = mvc.post("/api/v1/admin/users") {
            cookie(adminCookies.sessionCookie())
            header(AuthCookieSupport.CSRF_HEADER, adminCookies.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(
                mapOf("login" to newLogin, "displayName" to "초기비번 사용자", "systemRole" to "USER", "initialPassword" to initialPassword),
            )
        }.andExpect {
            status { isCreated() }
            jsonPath("$.login") { value(newLogin) }
        }.andReturn().response.contentAsString
        val newUserId = mapper.readTree(createdBody)["id"].asText()

        val newUserCookies = login(newLogin, initialPassword)
        mvc.get("/api/v1/auth/me") { cookie(newUserCookies.sessionCookie()) }.andExpect {
            status { isOk() }
            jsonPath("$.mustChangePassword") { value(true) }
        }

        // 일반 사용자도 인증 세션으로 GET /api/v1/auth/users를 조회해 멤버 후보를 받을 수 있다.
        val candidatesJson = mvc.get("/api/v1/auth/users") { cookie(newUserCookies.sessionCookie()) }.andExpect {
            status { isOk() }
        }.andReturn().response.contentAsString
        val logins = mapper.readTree(candidatesJson)["items"].map { it["login"].asText() }
        assertThat(logins).contains(adminLogin, newLogin)

        // 감사 로그에 초기 비밀번호 원문이나 해시가 남지 않는다.
        val auditStates = jdbc.sql("select after_state from core_audit_log where subject_id = ?")
            .param(newUserId).query(String::class.java).list()
        assertThat(auditStates.joinToString("\n")).doesNotContain(initialPassword).doesNotContain("\$2a\$")
    }
}

/** 데모 모드 ON에서 이전 실로그인 모드의 세션·CSRF 쿠키가 유효 여부와 무관하게 GET /demo/users에서 정리되는지 검증한다. */
@CoreIntegrationTest
@TestPropertySource(properties = ["plm.demo-mode.enabled=true", "plm.demo-mode.seed=true", "plm.auth.session-ttl-hours=12"])
class DemoStaleCookieCleanupHttpTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val users: UserService,
    @Autowired private val authService: AuthService,
) {
    @Test
    fun `데모 모드 GET demo users는 무효 실세션 쿠키를 자동 삭제하지만 보호 API는 무효 쿠키를 X-Demo-User로 우회하지 않는다`() {
        // 쿠키가 없으면 삭제 쿠키를 내리지 않는다.
        val cleanRes = mvc.get("/api/v1/demo/users").andExpect { status { isOk() } }.andReturn().response
        assertThat(cleanRes.getHeaders(HttpHeaders.SET_COOKIE)).isEmpty()

        // 무효 PLM_SESSION 쿠키가 들어오면 GET /demo/users가 삭제 쿠키를 내려 준다.
        val staleCookie = Cookie(AuthCookieSupport.SESSION_COOKIE, "stale-session-from-previous-mode")
        val clearedRes = mvc.get("/api/v1/demo/users") { cookie(staleCookie) }.andExpect { status { isOk() } }.andReturn().response
        val setCookies = clearedRes.getHeaders(HttpHeaders.SET_COOKIE)
        assertThat(setCookies.single { it.startsWith("${AuthCookieSupport.SESSION_COOKIE}=") }).contains("Max-Age=0")
        assertThat(setCookies.single { it.startsWith("${AuthCookieSupport.CSRF_COOKIE}=") }).contains("Max-Age=0")

        // 보호 API는 무효 쿠키가 있을 때 X-Demo-User로 우회하지 않고 401을 유지한다.
        mvc.get("/api/v1/me") {
            cookie(staleCookie)
            header("X-Demo-User", "admin")
        }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
    }

    @Test
    fun `데모 모드 GET demo users는 유효한 실세션과 CSRF 쿠키도 Max-Age=0으로 삭제해 이후 X-Demo-User 전환이 정상 동작한다`() {
        val realLogin = "demo-switch-${UUID.randomUUID().toString().take(8)}"
        val rawPassword = "DemoSw" + UUID.randomUUID().toString().replace("-", "").take(8) + "5"
        val created = users.create(realLogin, "이전 실로그인 사용자", SystemRole.USER)
        authService.ensureCredentialIfAbsent(created.id, rawPassword)

        val loginRes = mvc.post("/api/v1/auth/login") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("login" to realLogin, "password" to rawPassword))
        }.andExpect { status { isOk() } }.andReturn().response
        val loginSetCookies = loginRes.getHeaders(HttpHeaders.SET_COOKIE)
        val sessionToken = loginSetCookies.single { it.startsWith("${AuthCookieSupport.SESSION_COOKIE}=") }
            .substringAfter("${AuthCookieSupport.SESSION_COOKIE}=").substringBefore(";")
        val csrfToken = loginSetCookies.single { it.startsWith("${AuthCookieSupport.CSRF_COOKIE}=") }
            .substringAfter("${AuthCookieSupport.CSRF_COOKIE}=").substringBefore(";")
        val validSessionCookie = Cookie(AuthCookieSupport.SESSION_COOKIE, sessionToken)
        val validCsrfCookie = Cookie(AuthCookieSupport.CSRF_COOKIE, csrfToken)

        // 보호 API에서는 유효한 쿠키가 X-Demo-User보다 우선한다(기존 보안 경계 유지).
        mvc.get("/api/v1/me") {
            cookie(validSessionCookie)
            header("X-Demo-User", "pm")
        }.andExpect {
            status { isOk() }
            jsonPath("$.login") { value(realLogin) }
        }

        // 데모 진입 시 GET /demo/users는 유효한 PLM_SESSION 쿠키도 삭제(Max-Age=0)한다.
        val clearedBySession = mvc.get("/api/v1/demo/users") {
            cookie(validSessionCookie, validCsrfCookie)
        }.andExpect { status { isOk() } }.andReturn().response.getHeaders(HttpHeaders.SET_COOKIE)
        assertThat(clearedBySession.single { it.startsWith("${AuthCookieSupport.SESSION_COOKIE}=") }).contains("Max-Age=0")
        assertThat(clearedBySession.single { it.startsWith("${AuthCookieSupport.CSRF_COOKIE}=") }).contains("Max-Age=0")

        // PLM_CSRF 쿠키만 남아 있는 경우에도 삭제 쿠키를 내려 준다.
        val clearedByCsrfOnly = mvc.get("/api/v1/demo/users") {
            cookie(validCsrfCookie)
        }.andExpect { status { isOk() } }.andReturn().response.getHeaders(HttpHeaders.SET_COOKIE)
        assertThat(clearedByCsrfOnly.single { it.startsWith("${AuthCookieSupport.SESSION_COOKIE}=") }).contains("Max-Age=0")
        assertThat(clearedByCsrfOnly.single { it.startsWith("${AuthCookieSupport.CSRF_COOKIE}=") }).contains("Max-Age=0")

        // 쿠키가 정리된 뒤 X-Demo-User로 전환한 사용자(pm)가 정상 인식된다.
        mvc.get("/api/v1/me") {
            header("X-Demo-User", "pm")
        }.andExpect {
            status { isOk() }
            jsonPath("$.login") { value("pm") }
        }
    }
}
