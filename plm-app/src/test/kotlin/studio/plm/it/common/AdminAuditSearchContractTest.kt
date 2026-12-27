package studio.plm.it.common

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import jakarta.servlet.http.Cookie
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.app.admin.AdminAuditExportController
import studio.plm.app.admin.AdminPermissionController
import studio.plm.app.admin.PermissionCell
import studio.plm.app.admin.PermissionDecision
import studio.plm.app.admin.PermissionMatrix
import studio.plm.app.admin.PermissionRow
import studio.plm.app.admin.PermissionTable
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.AuditSearchFilter
import studio.plm.core.audit.AuditSearchItem
import studio.plm.core.audit.AuditSearchResult
import studio.plm.core.auth.AuthService
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import studio.plm.it.core.CoreIntegrationTest
import java.io.File
import java.util.UUID
import javax.sql.DataSource
import kotlin.reflect.KClass
import kotlin.reflect.full.primaryConstructor

/** docs/common/admin-audit-search.yaml이 서버의 경로·조건·필드·값과 같은지 확인한다. */
class AdminAuditSearchContractTest {
    private fun read(file: String): JsonNode = File(System.getProperty("plm.repo.root"), "docs/$file").reader(Charsets.UTF_8).use {
        jacksonObjectMapper().valueToTree(Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load<Any>(it))
    }

    private val spec = read("common/admin-audit-search.yaml")
    private val system = read("openapi.yaml")
    private fun JsonNode.keys() = fieldNames().asSequence().toSet()
    private fun JsonNode.texts() = map { it.textValue() }

    private fun resolve(ref: String): JsonNode {
        val (file, pointer) = ref.split("#")
        val found = (if (file.isEmpty()) spec else system.also { assertThat(file).isEqualTo("../openapi.yaml") }).at(pointer)
        assertThat(found.isMissingNode).describedAs(ref).isFalse()
        return found
    }

    @Test
    fun `경로와 조건과 응답이 컨트롤러와 같다`() {
        val served = listOf(AdminPermissionController::class.java, AdminAuditExportController::class.java).flatMap { type ->
            val base = type.getAnnotation(RequestMapping::class.java).value.single()
            type.declaredMethods.filter { it.isAnnotationPresent(GetMapping::class.java) }
                .map { base + it.getAnnotation(GetMapping::class.java).value.single() to it }
        }.toMap()
        assertThat(spec["paths"].keys()).isEqualTo(served.keys)
        for ((path, method) in served) {
            assertThat(spec["paths"][path].keys()).containsExactly("get")
            val get = spec["paths"][path]["get"]
            assertThat(get["security"].flatMap { it.keys() }).containsExactly("session", "demo")
            val query = get.path("parameters").map { resolve(it["\$ref"].asText()) }
            assertThat(query.map { it["in"].asText() }.toSet() - "query").isEmpty()
            assertThat(query.none { it.path("required").asBoolean() }).isTrue()
            val accepted = method.parameters.count { it.isAnnotationPresent(RequestParam::class.java) }
            assertThat(query).hasSize(accepted)
            if (accepted > 0) assertThat(query.map { it["name"].asText() }).isEqualTo(AuditSearchFilter::class.primaryConstructor!!.parameters.map { it.name })
            val statuses = setOf("200", "401", "403", "409") + if (accepted > 0) setOf("400") else emptySet()
            assertThat(get["responses"].keys()).isEqualTo(statuses)
            (statuses - "200").forEach {
                assertThat(resolve(get["responses"][it]["\$ref"].asText())["content"]["application/json"]["schema"]["\$ref"].asText())
                    .isEqualTo("../openapi.yaml#/components/schemas/Error")
            }
        }
        assertThat(resolve("#/components/responses/SessionConflict")["description"].asText()).contains("LOCK_CONFLICT")
        val limit = resolve("#/components/parameters/Limit")["schema"]
        assertThat(listOf(limit["minimum"].asInt(), limit["maximum"].asInt(), limit["default"].asInt()))
            .containsExactly(1, AuditLogService.MAX_LIMIT, AuditLogService.DEFAULT_LIMIT)
    }

    @Test
    fun `스키마의 필드와 값이 서버와 같고 모든 참조가 열린다`() {
        val schemas = spec["components"]["schemas"]
        val types: List<KClass<*>> = listOf(
            PermissionMatrix::class, PermissionTable::class, PermissionRow::class, PermissionCell::class, AuditSearchResult::class, AuditSearchItem::class,
        )
        assertThat(schemas.keys()).isEqualTo(types.map { it.simpleName }.toSet())
        for (type in types) {
            val schema = schemas[type.simpleName]
            val fields = type.primaryConstructor!!.parameters.map { it.name }.toSet()
            assertThat(schema["properties"].keys()).isEqualTo(fields)
            assertThat(schema["required"].texts().toSet()).isEqualTo(fields)
            assertThat(schema["additionalProperties"].asBoolean()).isFalse()
        }
        assertThat(schemas["PermissionCell"]["properties"]["decision"]["enum"].texts()).isEqualTo(PermissionDecision.entries.map { it.name })
        for (type in listOf(AuditSearchItem::class, PermissionCell::class)) type.primaryConstructor!!.parameters.forEach {
            val declared = schemas[type.simpleName]["properties"][it.name]["type"]
            assertThat(declared?.isArray == true && "null" in declared.texts()).describedAs("${type.simpleName}.${it.name}").isEqualTo(it.type.isMarkedNullable)
        }
        spec.findValues("\$ref").forEach { resolve(it.asText()) }
    }

    @Test
    fun `시각 형식은 문서와 서버가 같은 값을 받는다`() {
        val pattern = Regex(resolve("#/components/parameters/From")["schema"]["pattern"].asText())
        assertThat(resolve("#/components/parameters/To")["schema"]).isEqualTo(resolve("#/components/parameters/From")["schema"])
        for (valid in listOf("2026-12-27T00:00:00Z", "2026-12-27T00:00:00.1Z", "2026-12-27T00:00:00.123456Z")) assertThat(pattern.matches(valid)).isTrue()
        for (invalid in listOf("2026-12-27T00:00:00.1234567Z", "2026-12-27T00:00:00.Z", "2026-12-27T09:00:00+09:00", "2026-12-27T00:00Z", "2026-12-27")) {
            assertThat(pattern.matches(invalid)).describedAs(invalid).isFalse()
        }
    }

    @Test
    fun `시각 형식은 시 00~23과 분초 00~59만 받는다`() {
        val pattern = Regex(resolve("#/components/parameters/From")["schema"]["pattern"].asText())
        fun accepted(times: List<String>) = times.filter { pattern.matches("2026-12-27T${it}Z") }
        val numbers = (0..99).map { "%02d".format(it) }
        assertThat(accepted(numbers.map { "$it:00:00" })).isEqualTo(numbers.take(24).map { "$it:00:00" })
        assertThat(accepted(numbers.map { "00:$it:00" })).isEqualTo(numbers.take(60).map { "00:$it:00" })
        assertThat(accepted(numbers.map { "00:00:$it" })).isEqualTo(numbers.take(60).map { "00:00:$it" })
        assertThat(accepted(listOf("23:59:59.9", "23:59:59.999999"))).hasSize(2)
        assertThat(accepted(listOf("23:59:60.0", "23:59:60.123456", "24:00:00.0", "24:00:00.000000"))).isEmpty()
    }
}

@CoreIntegrationTest
class AdminAuditSearchSessionTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val users: UserService,
    @Autowired private val auth: AuthService,
    @Autowired private val dataSource: DataSource,
) {
    private val paths = listOf("permissions/matrix", "audit/search", "audit/export.csv").map { "/api/v1/admin/$it" }

    @Test
    fun `로그인 세션으로 조회하고 세션 갱신 경합은 409이며 잠금 해제 후 같은 세션으로 성공한다`() {
        val user = users.create(UUID.randomUUID().toString(), "합성 사용자", SystemRole.ADMIN)
        val password = "Plm7" + UUID.randomUUID().toString().take(10)
        auth.ensureCredentialIfAbsent(user.id, password)
        val session = auth.login(user.login, password)
        fun open(path: String) = mvc.get(path) { cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, session.sessionToken)) }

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
                for (path in paths) open(path).andExpect {
                    status { isConflict() }
                    jsonPath("$.code") { value("LOCK_CONFLICT") }
                    jsonPath("$.traceId") { isNotEmpty() }
                    jsonPath("$.violations") { isArray() }
                }
            } finally {
                lock.rollback()
            }
        }
        for (path in paths) open(path).andExpect { status { isOk() } }
        for (path in paths) mvc.get(path).andExpect { status { isUnauthorized() } }
        // 같은 컨텍스트를 쓰는 다른 테스트가 활성 사용자가 없는 상태를 확인한다.
        JdbcTemplate(dataSource).update("update core_user set active = false where id = ?", user.id)
    }
}
