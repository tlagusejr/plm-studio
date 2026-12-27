package studio.plm.it.observability

import jakarta.servlet.http.Cookie
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.core.auth.AuthService
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import studio.plm.it.core.CoreIntegrationTest
import java.util.UUID
import javax.sql.DataSource
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.app.observability.*
import java.io.File
import kotlin.reflect.full.primaryConstructor

class ClientErrorContractTest {
    private val spec = File(System.getProperty("plm.repo.root"), "docs/common/client-errors.yaml").reader().use {
        jacksonObjectMapper().valueToTree<com.fasterxml.jackson.databind.JsonNode>(
            Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load<Any>(it),
        )
    }

    @Test
    fun `전용 계약에 접수와 관리자 조회의 실제 응답 및 제한을 명시한다`() {
        val paths = spec["paths"]
        assertThat(paths.size()).isEqualTo(2)
        val responses = paths["/api/v1/client-errors"]["post"]["responses"]
        assertThat(responses.fieldNames().asSequence().toSet()).containsExactlyInAnyOrder("202", "400", "401", "403", "409", "413", "429", "503")
        for (status in listOf("202", "413", "429", "503")) assertThat(responses[status].has("content")).isFalse()
        assertThat(responses["429"]["headers"]["Retry-After"]["required"].asBoolean()).isTrue()
        val get = paths["/api/v1/admin/monitoring/client-errors"]["get"]
        assertThat(get["responses"].fieldNames().asSequence().toSet()).containsExactlyInAnyOrder("200", "400", "401", "403", "409")
        for (operation in listOf(responses, get["responses"])) {
            assertThat(operation["409"]["\$ref"].asText()).isEqualTo("#/components/responses/SessionConflict")
        }
        val conflict = spec["components"]["responses"]["SessionConflict"]
        assertThat(conflict["description"].asText()).contains("LOCK_CONFLICT")
        assertThat(conflict["content"]["application/json"]["schema"]["\$ref"].asText())
            .isEqualTo("../openapi.yaml#/components/schemas/Error")
        assertThat(get["parameters"][0]["schema"]["default"].asInt()).isEqualTo(50)
        assertThat(get["parameters"][0]["schema"]["maximum"].asInt()).isEqualTo(100)
    }

    @Test
    fun `필드와 허용 목록이 서버와 일치한다`() {
        val schemas = spec["components"]["schemas"]
        for (type in listOf(ClientErrorReport::class, ClientErrorEvent::class, ClientErrorList::class)) {
            val schema = schemas[type.simpleName]
            assertThat(schema["properties"].fieldNames().asSequence().toSet())
                .isEqualTo(type.primaryConstructor!!.parameters.map { it.name }.toSet())
            assertThat(schema["additionalProperties"].asBoolean()).isFalse()
        }
        fun values(key: String, schema: String = "ClientErrorReport") =
            schemas[schema]["properties"][key]["enum"].map { it.asText() }
        assertThat(values("kind")).isEqualTo(ClientErrorKind.entries.map { it.name })
        assertThat(values("screen")).isEqualTo(ClientScreen.entries.map { it.name })
        assertThat(values("bundle")).isEqualTo(ClientBundle.entries.map { it.name })
        assertThat(values("name")).isEqualTo(ClientErrorName.entries.map { it.name })
        assertThat(values("summary", "ClientErrorEvent")).isEqualTo(ClientErrorKind.entries.map { it.summary })
        assertThat(values("storage", "ClientErrorList")).isEqualTo(ClientErrorStorage.entries.map { it.name })
    }
}

@CoreIntegrationTest
class ClientErrorSessionConflictTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val users: UserService,
    @Autowired private val auth: AuthService,
    @Autowired private val dataSource: DataSource,
) {
    @Test
    fun `두 경로 모두 세션 갱신 경합은 409이며 잠금 해제 후 같은 세션으로 성공한다`() {
        val user = users.create(UUID.randomUUID().toString(), "합성 사용자", SystemRole.ADMIN)
        val password = "Plm7" + UUID.randomUUID().toString().take(10)
        auth.ensureCredentialIfAbsent(user.id, password)
        val session = auth.login(user.login, password)
        fun report() = mvc.post("/api/v1/client-errors") {
            cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, session.sessionToken))
            header(AuthCookieSupport.CSRF_HEADER, session.csrfToken)
            contentType = MediaType.APPLICATION_JSON
            content = """{"kind":"JS","screen":"WBS","name":"TypeError","version":"dev"}"""
        }
        fun listErrors() = mvc.get("/api/v1/admin/monitoring/client-errors") {
            cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, session.sessionToken))
        }
        assertThat(JdbcTemplate(dataSource).update(
            "update core_auth_session set last_seen_at = dateadd('MINUTE', -10, last_seen_at) where user_id = ?", user.id,
        )).isEqualTo(1)
        dataSource.connection.use { lock ->
            lock.autoCommit = false
            try {
                lock.prepareStatement("select id from core_auth_session where user_id = ? for update").use {
                    it.setString(1, user.id)
                    it.executeQuery().use { rows -> assertThat(rows.next()).isTrue() }
                }
                for (request in listOf(report(), listErrors())) request.andExpect {
                    status { isConflict() }
                    jsonPath("$.code") { value("LOCK_CONFLICT") }
                    jsonPath("$.traceId") { isNotEmpty() }
                    jsonPath("$.message") { isNotEmpty() }
                    jsonPath("$.violations") { isArray() }
                }
            } finally {
                lock.rollback()
            }
        }
        report().andExpect { status { isAccepted() } }
        listErrors().andExpect { status { isOk() } }
    }
}
