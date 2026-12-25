package studio.plm.observability

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import studio.plm.app.observability.SensitiveDataMasker

class SensitiveDataMaskerTest {

    @Test
    fun `민감 헤더는 대소문자와 무관하게 마스킹하고 일반 헤더는 유지한다`() {
        val masked = SensitiveDataMasker.maskHeaders(
            mapOf(
                "Authorization" to "Bearer secret-jwt-token",
                "cookie" to "JSESSIONID=abc123",
                "Set-Cookie" to "session=xyz; HttpOnly",
                "X-Metrics-Token" to "metrics-secret-99",
                "X-Api-Key" to "api-key-123",
                "X-Custom-Secret" to "my-secret",
                "Accept" to "application/json",
                "X-Request-Id" to "req-001",
            ),
        )

        assertThat(masked["Authorization"]).isEqualTo("***")
        assertThat(masked["cookie"]).isEqualTo("***")
        assertThat(masked["Set-Cookie"]).isEqualTo("***")
        assertThat(masked["X-Metrics-Token"]).isEqualTo("***")
        assertThat(masked["X-Api-Key"]).isEqualTo("***")
        assertThat(masked["X-Custom-Secret"]).isEqualTo("***")
        assertThat(masked["Accept"]).isEqualTo("application/json")
        assertThat(masked["X-Request-Id"]).isEqualTo("req-001")
    }

    @Test
    fun `쿼리스트링의 민감 파라미터만 마스킹하고 일반 파라미터는 유지한다`() {
        val masked = SensitiveDataMasker.maskQueryString("page=2&password=p@ss123&token=tok_abc&clientSecret=shh&sort=asc")

        assertThat(masked).isEqualTo("page=2&password=***&token=***&clientSecret=***&sort=asc")
        assertThat(SensitiveDataMasker.maskQueryString(null)).isNull()
        assertThat(SensitiveDataMasker.maskQueryString("")).isEmpty()
    }

    @Test
    fun `중첩 맵과 인라인 문자열의 비밀값도 마스킹한다`() {
        val masked = SensitiveDataMasker.maskKeyValues(
            mapOf(
                "user" to "admin",
                "password" to "raw-pass",
                "nested" to mapOf(
                    "access_token" to "tok-999",
                    "apiKey" to "k-123",
                    "safe" to "ok",
                ),
                "note" to "Authorization=Bearer eyJ123.abc password=hello secret:world",
            ),
        )

        assertThat(masked["user"]).isEqualTo("admin")
        assertThat(masked["password"]).isEqualTo("***")
        @Suppress("UNCHECKED_CAST")
        val nested = masked["nested"] as Map<String, Any?>
        assertThat(nested["access_token"]).isEqualTo("***")
        assertThat(nested["apiKey"]).isEqualTo("***")
        assertThat(nested["safe"]).isEqualTo("ok")
        assertThat(masked["note"] as String)
            .doesNotContain("eyJ123")
            .doesNotContain("hello")
            .doesNotContain("world")
            .contains("***")
    }

    @Test
    fun `줄바꿈과 제어문자를 치환해 로그 인젝션을 막는다`() {
        val raw = "ok\r\nFAKE_LOG level=INFO\u0000\u001b[31m"
        val sanitized = SensitiveDataMasker.sanitizeLogValue(raw)

        assertThat(sanitized).doesNotContain("\r", "\n", "\u0000", "\u001b")
        assertThat(sanitized).contains("ok")
    }
}
