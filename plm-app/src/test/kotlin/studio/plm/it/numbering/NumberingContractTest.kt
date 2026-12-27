package studio.plm.it.numbering

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import jakarta.servlet.http.Cookie
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.http.MediaType
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.numbering.IssuedNumber
import studio.plm.core.auth.AuthService
import studio.plm.core.numbering.NumberingDatePattern
import studio.plm.core.numbering.NumberingRuleInput
import studio.plm.core.numbering.NumberingRuleList
import studio.plm.core.numbering.NumberingRuleView
import studio.plm.core.numbering.NumberingTarget
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import java.io.File
import java.util.UUID
import javax.sql.DataSource
import kotlin.reflect.full.primaryConstructor

/** docs/common/numbering.yaml이 서버와 같은지, 실제 로그인에서 세션 규칙과 업무 충돌이 구별되는지 확인한다. */
@PdmIntegrationTest
@TestPropertySource(properties = ["plm.auth.bcrypt-strength=4"])
class NumberingContractTest(
    @Autowired @Qualifier("requestMappingHandlerMapping") private val mapping: RequestMappingHandlerMapping,
    @Autowired private val auth: AuthService,
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val dataSource: DataSource,
) : PdmFixture() {
    private val spec = File(System.getProperty("plm.repo.root"), "docs/common/numbering.yaml").reader(Charsets.UTF_8).use {
        jacksonObjectMapper().valueToTree<JsonNode>(Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load<Any>(it))
    }
    private val schemas = spec["components"]["schemas"]

    private fun JsonNode.keys() = fieldNames().asSequence().toSet()
    private fun JsonNode.strings() = map { it.asText() }

    @Test
    fun `등록된 채번 경로와 응답 상태가 명세와 같다`() {
        val routes = mapping.handlerMethods.filterValues { it.beanType.packageName == "studio.plm.app.numbering" }.keys
            .flatMap { info -> info.patternValues.flatMap { path -> info.methodsCondition.methods.map { "${it.name.lowercase()} $path" } } }
        val operations = spec["paths"].properties().flatMap { (path, methods) -> methods.properties().map { (method, op) -> "$method $path" to op } }.toMap()
        assertThat(operations.keys).containsExactlyInAnyOrderElementsOf(routes)
        val statuses = operations.mapValues { (_, op) -> op["responses"].keys() }
        val rules = "/api/v1/admin/numbering-rules"
        assertThat(statuses).isEqualTo(
            mapOf(
                "get $rules" to setOf("200", "401", "403", "409"),
                "post $rules" to setOf("201", "400", "401", "403", "404", "409"),
                "put $rules/{ruleId}" to setOf("200", "400", "401", "403", "404", "409"),
                "post /api/v1/numbering/next/{targetType}" to setOf("200", "400", "401", "403", "404", "409"),
            ),
        )
        // 쓰기의 세션 인증에는 CSRF가 함께 필요하다.
        for ((name, op) in operations) assertThat(op["security"][0].keys()).isEqualTo(if (name.startsWith("get")) setOf("session") else setOf("session", "csrf"))
        for (ref in spec.findValuesAsText("\$ref").filter { it.startsWith("#") }) assertThat(spec.at(ref.drop(1)).isMissingNode).describedAs(ref).isFalse()
    }

    @Test
    fun `필드와 허용 목록이 서버와 같다`() {
        assertThat(schemas["NumberingTarget"]["enum"].strings()).isEqualTo(NumberingTarget.entries.map { it.name })
        assertThat(schemas["NumberingDatePattern"]["enum"].strings()).isEqualTo(NumberingDatePattern.entries.map { it.name })
        for ((name, type) in mapOf("NumberingRule" to NumberingRuleView::class, "NumberingRuleList" to NumberingRuleList::class, "IssuedNumber" to IssuedNumber::class)) {
            val fields = type.primaryConstructor!!.parameters.map { it.name }
            assertThat(schemas[name]["properties"].keys()).containsExactlyInAnyOrderElementsOf(fields)
            assertThat(schemas[name]["required"].strings()).containsExactlyInAnyOrderElementsOf(fields)
        }
        val input = NumberingRuleInput::class.primaryConstructor!!.parameters
        for (name in listOf("NumberingRuleCreate", "NumberingRuleUpdate")) {
            assertThat(schemas[name]["properties"].keys()).isEqualTo(input.map { it.name }.toSet() + setOf("targetType", "scopeId"))
        }
        assertThat(schemas["NumberingRuleUpdate"]["required"].strings()).containsExactlyInAnyOrderElementsOf(input.filterNot { it.type.isMarkedNullable }.map { it.name })
    }

    @Test
    fun `실제 로그인은 CSRF가 필요하고 세션 갱신 충돌은 번호를 쓰지 않는다`() {
        jdbc.update("update core_numbering_rule set active = false, active_key = null")
        val scope = newScope()
        val admin = login(SystemRole.ADMIN)
        val rule = call(
            "POST", "/admin/numbering-rules", admin,
            body = mapOf("targetType" to "PART", "scopeId" to scope.id, "prefix" to "P", "datePattern" to "NONE", "seqDigits" to 1, "startValue" to 9, "separator" to "-"),
        ).expect(201)["id"].asText()
        val password = "Plm7" + UUID.randomUUID().toString().take(10)
        auth.ensureCredentialIfAbsent(uid(scope.editor), password)
        val session = auth.login(scope.editor, password)

        fun send(builder: MockHttpServletRequestBuilder, csrf: String? = session.csrfToken): Pair<Int, JsonNode> {
            builder.cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, session.sessionToken))
            csrf?.let { builder.header(AuthCookieSupport.CSRF_HEADER, it) }
            return mvc.perform(builder).andReturn().response.let { it.status to mapper.readTree(it.contentAsByteArray) }
        }
        fun next(csrf: String? = session.csrfToken) = send(
            post("/api/v1/numbering/next/PART").contentType(MediaType.APPLICATION_JSON).content("""{"scopeId":"${scope.id}"}"""), csrf,
        )
        fun Pair<Int, JsonNode>.expect(status: Int, code: String) {
            assertThat(first).describedAs(second.toString()).isEqualTo(status)
            assertThat(second["code"].asText()).isEqualTo(code)
        }
        fun issued() = jdbc.queryForObject("select count(*) from core_numbering_sequence where rule_id = ?", Int::class.java, rule)

        next(csrf = null).expect(403, "FORBIDDEN")
        next(csrf = "wrong").expect(403, "FORBIDDEN")
        send(get("/api/v1/admin/numbering-rules")).expect(403, "FORBIDDEN")

        assertThat(jdbc.update("update core_auth_session set last_seen_at = dateadd('MINUTE', -10, last_seen_at) where user_id = ?", uid(scope.editor))).isOne()
        dataSource.connection.use { lock ->
            lock.autoCommit = false
            try {
                lock.prepareStatement("select id from core_auth_session where user_id = ? for update").use {
                    it.setString(1, uid(scope.editor))
                    it.executeQuery().use { rows -> assertThat(rows.next()).isTrue() }
                }
                next().expect(409, "LOCK_CONFLICT")
            } finally {
                lock.rollback()
            }
        }
        assertThat(issued()).isZero()
        next().let { (status, json) ->
            assertThat(status).describedAs(json.toString()).isEqualTo(200)
            assertThat(json["number"].asText()).isEqualTo("P-9")
        }
        next().expect(409, "INVALID_TRANSITION")
    }
}
