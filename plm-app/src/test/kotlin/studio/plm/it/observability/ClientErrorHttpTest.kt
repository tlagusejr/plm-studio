package studio.plm.it.observability

import com.fasterxml.jackson.databind.ObjectMapper
import io.micrometer.core.instrument.MeterRegistry
import jakarta.servlet.http.Cookie
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.actuate.observability.AutoConfigureObservability
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.http.MediaType
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.observability.RuntimeEventRingBuffer
import studio.plm.core.auth.AuthService
import studio.plm.core.auth.LoginResult
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import studio.plm.it.core.CoreIntegrationTest
import java.util.UUID

@CoreIntegrationTest
@AutoConfigureObservability
@ExtendWith(OutputCaptureExtension::class)
@TestPropertySource(properties = ["plm.observability.client-error-log-dir="])
class ClientErrorHttpTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val users: UserService,
    @Autowired private val auth: AuthService,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val metrics: MeterRegistry,
    @Autowired private val ring: RuntimeEventRingBuffer,
) {
    private val postPath = "/api/v1/client-errors"
    private val listPath = "/api/v1/admin/monitoring/client-errors"
    private val sample = """{"kind":"JS","screen":"WBS","name":"TypeError","version":"dev"}"""

    private fun session(role: SystemRole = SystemRole.USER): LoginResult {
        val user = users.create(UUID.randomUUID().toString(), "합성 사용자", role)
        val raw = "Plm7" + UUID.randomUUID().toString().take(10)
        auth.ensureCredentialIfAbsent(user.id, raw)
        return auth.login(user.login, raw)
    }

    private fun LoginResult.cookie() = Cookie(AuthCookieSupport.SESSION_COOKIE, sessionToken)

    private fun send(user: LoginResult, payload: String = sample) = mvc.post(postPath) {
        cookie(user.cookie())
        header(AuthCookieSupport.CSRF_HEADER, user.csrfToken)
        header("X-Request-Id", "SyntheticMarker")
        contentType = MediaType.APPLICATION_JSON
        content = payload
    }.andReturn().response

    @Test
    fun `세션과 CSRF 확인 후 원래 5xx 요청과 접수를 구분하고 ADMIN만 본다`(output: CapturedOutput) {
        val user = session()
        val admin = session(SystemRole.ADMIN)
        val original = UUID.randomUUID().toString()
        val payload = sample.replace("JS", "API_5XX").dropLast(1) + ""","originalTraceId":"$original"}"""
        mvc.post(postPath) { header("X-Demo-User", "admin") }.andExpect { status { isUnauthorized() } }
        mvc.post(postPath) { cookie(user.cookie()) }.andExpect { status { isForbidden() } }
        mvc.get(listPath).andExpect { status { isUnauthorized() } }
        mvc.get(listPath) { cookie(user.cookie()) }.andExpect { status { isForbidden() } }
        val before = ring.totalRecordedErrorCount()
        val result = send(user, payload)
        assertThat(result.status).isEqualTo(202)
        assertThat(result.contentAsByteArray).isEmpty()
        val receipt = result.getHeader("X-Trace-Id")
        assertThat(receipt).isNotBlank().isNotEqualTo(original)
        assertThat(result.getHeader("X-Request-Id")).isEqualTo(receipt)
        assertThat(send(user, payload.replace(original, UUID.randomUUID().toString())).status).isEqualTo(202)
        mvc.get("$listPath?limit=1") {
            cookie(admin.cookie())
            header("X-Request-Id", "SyntheticMarker")
        }.andExpect {
            status { isOk() }
            jsonPath("$.storage") { value("MEMORY") }
            jsonPath("$.items[0].userId") { value(user.actor.userId) }
            jsonPath("$.items[0].receiptTraceId") { value(receipt) }
            jsonPath("$.items[0].report.originalTraceId") { value(original) }
            jsonPath("$.items[0].summary") { value("SERVER_FAILED") }
            jsonPath("$.items[0].receivedAt") { isNotEmpty() }
        }
        for (limit in listOf("0", "101", "bad")) {
            mvc.get("$listPath?limit=$limit") { cookie(admin.cookie()) }.andExpect { status { isBadRequest() } }
        }
        assertThat(ring.totalRecordedErrorCount()).isEqualTo(before)
        assertThat(metrics.get("plm.client.errors").tag("kind", "API_5XX").counter().count()).isEqualTo(1.0)
        val tags = metrics.get("plm.client.errors").counters().flatMap { it.id.tags }.map { it.key }
        assertThat(tags).allMatch { it in setOf("kind", "application") }
        assertThat(output.all).doesNotContain("SyntheticMarker")
    }

    @Test
    fun `필드 값 타입 중복 키와 뒤따르는 JSON을 거절하고 원문을 남기지 않는다`(output: CapturedOutput) {
        val user = session()
        val invalid = listOf(
            sample.replace("WBS", "SyntheticMarker\\n"),
            sample.replace("TypeError", "SyntheticMarker"),
            sample.replace("dev", "SyntheticMarker"),
            sample + sample, "[]", "null", "{",
        ) + listOf(
            """"name":"Error"""", """"stack":"SyntheticMarker"""", """"userId":"SyntheticMarker"""",
            """"line":2""", """"bundle":"MAIN","line":"1"""", """"bundle":"MAIN","line":0""",
            """"bundle":"SyntheticMarker"""", """"originalTraceId":"${UUID.randomUUID()}"""",
        ).map { sample.dropLast(1) + ",$it}" }
        invalid.forEach {
            val response = send(user, it)
            assertThat(response.status).isEqualTo(400)
            assertThat(response.contentAsString).doesNotContain("SyntheticMarker")
        }
        val admin = session(SystemRole.ADMIN)
        val body = mvc.get(listPath) { cookie(admin.cookie()) }.andReturn().response.contentAsString
        assertThat(body).doesNotContain(user.actor.userId, "SyntheticMarker")
        assertThat(output.all).doesNotContain("SyntheticMarker")
    }

    @Test
    fun `8192 바이트 경계와 사용자별 분당 20회 제한에 빈 응답과 재시도 시간을 준다`() {
        val user = session()
        val large = send(user, sample.padEnd(8193))
        assertThat(large.status).isEqualTo(413)
        assertThat(large.contentAsByteArray).isEmpty()
        repeat(19) { assertThat(send(user, sample.padEnd(8192)).status).isEqualTo(202) }
        val limited = send(user)
        assertThat(limited.status).isEqualTo(429)
        assertThat(limited.contentAsByteArray).isEmpty()
        assertThat(limited.getHeader("Retry-After")!!.toInt()).isBetween(1, 60)
        assertThat(send(session()).status).isEqualTo(202)
        assertThat(metrics.get("plm.client.errors.reports").tag("result", "limited").counter().count()).isPositive()
        val admin = session(SystemRole.ADMIN)
        val items = mapper.readTree(mvc.get(listPath) { cookie(admin.cookie()) }.andReturn().response.contentAsString)["items"]
        assertThat(items.filter { it["userId"].asText() == user.actor.userId }).hasSize(1)
        assertThat(items.first()["report"].has("originalTraceId")).isFalse()
    }
}
