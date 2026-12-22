package studio.plm.it.pdm

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.assertj.core.api.Assertions.assertThat
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import studio.plm.pdm.api.PdmRole
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 실제 빈과 전체 H2 마이그레이션으로 실행하는 PDM 앱 통합 테스트. 대역을 쓰지 않는다. */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@AutoConfigureMockMvc
@ActiveProfiles("test")
@Import(SqlCaptureConfiguration::class)
annotation class PdmIntegrationTest

data class PdmReply(val status: Int, val json: JsonNode, val raw: MockHttpServletResponse) {
    fun expect(expected: Int, code: String? = null): JsonNode {
        assertThat(status).describedAs(json.toString()).isEqualTo(expected)
        if (code != null) assertThat(json["code"].asText()).isEqualTo(code)
        return json
    }
}

/** it/pdm/part, bom, vault, change가 상속하는 공통 HTTP 도구(W1 소유). [version]은 마지막으로 받은 scopeVersion이다. */
abstract class PdmFixture {
    @Autowired lateinit var mvc: MockMvc
    @Autowired lateinit var mapper: ObjectMapper
    @Autowired lateinit var users: UserService
    @Autowired lateinit var sql: SqlCountCapture

    class Scope(val id: String, val manager: String, val editor: String, val editor2: String, val approver: String, val approver2: String, val viewer: String, val outsider: String) {
        var version = 0L
        val path get() = "/pdm/scopes/$id"
    }

    fun login(role: SystemRole = SystemRole.USER): String = users.create(UUID.randomUUID().toString(), "사용자", role).login

    fun uid(login: String): String = users.findActiveActor(login)!!.userId

    fun newScope(): Scope {
        val manager = login()
        val created = call("POST", "/pdm/scopes", manager, null, mapOf("code" to "s-${UUID.randomUUID().toString().take(8)}", "name" to "범위")).expect(201)
        val scope = Scope(created["id"].asText(), manager, login(), login(), login(), login(), login(), login())
        scope.version = created["scopeVersion"].asLong()
        mapOf(scope.editor to PdmRole.EDITOR, scope.editor2 to PdmRole.EDITOR, scope.approver to PdmRole.APPROVER, scope.approver2 to PdmRole.APPROVER, scope.viewer to PdmRole.VIEWER)
            .forEach { (login, role) -> write(scope, "PUT", "/members/${uid(login)}", mapOf("role" to role), manager) }
        return scope
    }

    fun call(method: String, path: String, login: String?, version: Long? = null, body: Any? = null): PdmReply {
        val builder = request(HttpMethod.valueOf(method), "/api/v1$path")
        login?.let { builder.header("X-Demo-User", it) }
        version?.let { builder.header("If-Match", "\"$it\"") }
        body?.let { builder.contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(it)) }
        return reply(mvc.perform(builder).andReturn().response)
    }

    /** 문서 체크인용 multipart 호출. */
    fun upload(path: String, login: String, version: Long?, file: MockMultipartFile, params: Map<String, String> = emptyMap()): PdmReply {
        val builder = multipart("/api/v1$path").file(file)
        builder.header("X-Demo-User", login)
        version?.let { builder.header("If-Match", "\"$it\"") }
        params.forEach { (k, v) -> builder.param(k, v) }
        return reply(mvc.perform(builder).andReturn().response)
    }

    fun get(scope: Scope, suffix: String = "", login: String = scope.viewer): JsonNode = call("GET", scope.path + suffix, login).expect(200)

    /** 성공하는 쓰기. scopeVersion이 정확히 1 오르는지 확인하고 result를 돌려준다. */
    fun write(scope: Scope, method: String, suffix: String, body: Any?, login: String = scope.editor, status: Int = 200): JsonNode {
        val json = call(method, scope.path + suffix, login, scope.version, body).expect(status)
        assertThat(json["scopeId"].asText()).isEqualTo(scope.id)
        assertThat(json["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
        scope.version++
        return json["result"]
    }

    fun <T> race(first: () -> T, second: () -> T): List<T> {
        val barrier = CyclicBarrier(2)
        val pool = Executors.newFixedThreadPool(2)
        try {
            return listOf(first, second).map { op -> pool.submit(Callable { barrier.await(10, TimeUnit.SECONDS); op() }) }.map { it.get(30, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
    }

    private fun reply(response: MockHttpServletResponse): PdmReply {
        val json = response.contentType?.contains("json") == true
        return PdmReply(response.status, if (json) mapper.readTree(response.contentAsByteArray) else mapper.nullNode(), response)
    }
}
