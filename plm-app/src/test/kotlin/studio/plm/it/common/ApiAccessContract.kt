package studio.plm.it.common

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.web.ActorInterceptor

/** 명세의 인증 선언을 [ActorInterceptor]의 규칙과 대조한다. PMS·PDM·공통 명세가 함께 쓴다. */
internal object ApiAccessContract {
    private val METHODS = setOf("get", "post", "put", "patch", "delete")
    private fun JsonNode.keys() = fieldNames().asSequence().toSet()

    /** [demoUser]는 다른 문서를 가리키는 참조를 푼 선언이다. */
    fun verifySchemes(schemes: JsonNode, demoUser: JsonNode = schemes.path("demoUser")) {
        mapOf(
            "session" to (schemes.path("session") to ("cookie" to AuthCookieSupport.SESSION_COOKIE)),
            "csrf" to (schemes.path("csrf") to ("header" to AuthCookieSupport.CSRF_HEADER)),
            "demoUser" to (demoUser to ("header" to ActorInterceptor.DEMO_USER_HEADER)),
        ).forEach { (name, declared) ->
            val (scheme, expected) = declared
            assertThat(scheme.path("in").asText() to scheme.path("name").asText()).describedAs("securitySchemes.$name").isEqualTo(expected)
        }
    }

    /** 세션 쓰기에는 CSRF 헤더가 함께 필요하다. */
    fun session(method: String): Set<String> = if (method == "get") setOf("session") else setOf("session", "csrf")

    /** 보호 경로는 세션이나 데모 사용자 중 하나로 부른다. */
    fun protected(method: String): Set<Set<String>> = setOf(session(method), setOf("demoUser"))

    fun securityOf(doc: JsonNode, operation: JsonNode): Set<Set<String>> =
        (operation["security"] ?: doc["security"]).map { it.keys() }.toSet()

    /** [public]이 아닌 모든 작업의 인증 선언과, 인증 단계에서 나올 수 있는 오류를 확인한다. */
    fun verifyProtected(doc: JsonNode, public: Set<String> = emptySet()) {
        verifySchemes(doc.at("/components/securitySchemes"))
        doc["paths"].properties().forEach { (path, item) ->
            item.properties().filter { it.key in METHODS }.forEach { (method, operation) ->
                val route = "$method $path"
                val statuses = operation["responses"].keys()
                if (route in public) {
                    assertThat(securityOf(doc, operation)).describedAs(route).isEmpty()
                    assertThat(statuses).describedAs(route).doesNotContain("401", "409")
                } else {
                    assertThat(securityOf(doc, operation)).describedAs(route).isEqualTo(protected(method))
                    // 세션의 최종 접속 시각을 갱신하므로 조회도 409 LOCK_CONFLICT를 낼 수 있다.
                    assertThat(statuses).describedAs(route).contains("401", "409")
                    if (method != "get") assertThat(statuses).describedAs(route).contains("403")
                }
            }
        }
    }
}
