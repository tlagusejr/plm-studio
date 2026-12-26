package studio.plm.it.common

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ArrayNode
import com.fasterxml.jackson.databind.node.ObjectNode
import jakarta.servlet.http.Cookie
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.observability.ClientErrorController
import studio.plm.app.web.ActorInterceptor
import studio.plm.core.auth.AuthService
import studio.plm.core.auth.CoreAuthSessionRepository
import studio.plm.core.auth.PasswordHasher
import studio.plm.core.cache.CacheProviderType
import studio.plm.core.cache.PlmCacheNames
import studio.plm.core.code.GroupInput
import studio.plm.core.code.ItemInput
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.setting.SystemSettingKey
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import studio.plm.it.core.CoreIntegrationTest
import studio.plm.pms.api.ItemsResponse
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.reflect.KClass
import kotlin.reflect.KType
import kotlin.reflect.full.primaryConstructor
import kotlin.reflect.full.withNullability
import kotlin.reflect.jvm.kotlinFunction

@CoreIntegrationTest
@TestPropertySource(properties = ["plm.demo-mode.enabled=true", "plm.demo-mode.seed=false", "plm.auth.bcrypt-strength=4"])
class CommonOpenApiContractTest @Autowired constructor(
    @Qualifier("requestMappingHandlerMapping") private val mapping: RequestMappingHandlerMapping,
    private val mvc: MockMvc,
    private val mapper: ObjectMapper,
    private val users: UserService,
    private val auth: AuthService,
    private val sessionRows: CoreAuthSessionRepository,
    private val userRows: CoreUserRepository,
    private val transactions: PlatformTransactionManager,
) {
    private fun read(file: String): ObjectNode =
        File(System.getProperty("plm.repo.root"), "docs/$file").reader(Charsets.UTF_8).use {
            mapper.valueToTree(Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load<Any>(it))
        }

    private val spec = read("common/openapi.yaml")
    private val browser = read("common/client-errors.yaml")
    private val system = read("openapi.yaml")
    private val schemas = spec.at("/components/schemas")
    private val base = "/api/v1"
    private val groups = "/admin/code-groups"
    private val group = "$groups/{groupCode}"
    private val items = "$group/items"
    private val item = "$items/{itemId}"
    private val setting = "/admin/settings/{key}"
    private val reset = "/admin/users/{userId}/password-reset"

    private val authWrites = mapOf(
        "/auth/login" to "post", "/auth/logout" to "post", "/auth/password" to "put", reset to "post",
    )

    private fun JsonNode.keys() = fieldNames().asSequence().toSet()
    private fun JsonNode.strings() = map { it.asText() }.toSet()
    private fun JsonNode.schema() = at("/content/application~1json/schema")
    private fun JsonNode.resolve(doc: JsonNode = spec) = resolveWithDocument(doc).second

    // 외부 스키마 안의 로컬 참조는 해당 스키마가 정의된 문서에서 이어서 찾는다.
    private fun JsonNode.resolveWithDocument(doc: JsonNode): Pair<JsonNode, JsonNode> {
        val ref = get("\$ref")?.asText() ?: return doc to this
        val root = when (ref.substringBefore('#')) {
            "" -> doc
            "../openapi.yaml" -> system
            else -> throw AssertionError("지원하지 않는 참조 $ref")
        }
        val pointer = ref.substringAfter('#', "")
        assertThat(pointer).describedAs(ref).startsWith("/")
        val target = root.at(pointer)
        assertThat(target.isMissingNode).describedAs(ref).isFalse()
        return root to target
    }

    // 실제로 등록된 MVC 매핑에서 출발한다. 기존 명세와 겹치거나 새 매핑이 문서에 빠져도 실패한다.
    private val handlers = mapping.handlerMethods.filterValues {
        it.beanType.packageName.substringAfterLast('.') in setOf("auth", "cache", "code", "setting", "observability")
    }.flatMap { (info, handler) ->
        info.patternValues.flatMap { path ->
            info.methodsCondition.methods.map { method -> "${method.name.lowercase()} $path" to handler }
        }
    }.let { entries -> entries.toMap().also { assertThat(it).hasSize(entries.size) } }

    private fun operations(doc: JsonNode): Map<String, JsonNode> {
        assertThat(doc.path("servers").size()).isLessThanOrEqualTo(1)
        val prefix = doc.at("/servers/0/url").asText("").trimEnd('/')
        val entries = doc["paths"].properties().flatMap { (path, methods) ->
            assertThat(path).startsWith("/")
            methods.properties().map { (method, op) -> "${method.lowercase()} $prefix$path" to op }
        }
        return entries.toMap().also { assertThat(it).hasSize(entries.size) }
    }

    private fun verifyRoutes(doc: JsonNode, client: JsonNode = browser) {
        val commonRoutes = operations(doc).keys
        val browserRoutes = operations(client).keys
        assertThat(commonRoutes.intersect(browserRoutes)).isEmpty()
        assertThat(commonRoutes + browserRoutes).containsExactlyInAnyOrderElementsOf(handlers.keys)
        val browserHandlers = handlers.filterValues { it.beanType == ClientErrorController::class.java }
        assertThat(browserRoutes).containsExactlyInAnyOrderElementsOf(browserHandlers.keys)
        assertThat(commonRoutes).hasSize(23)
        assertThat(browserRoutes).hasSize(2)
    }

    @Test
    fun `두 계약 각각의 누락과 중복과 메서드 변경 및 미등록 작업을 거부한다`() {
        verifyRoutes(spec)
        for (common in listOf(true, false)) {
            val source = if (common) spec else browser
            val path = if (common) "/auth/me" else "/api/v1/admin/monitoring/client-errors"
            val other = if (common) "/client-errors" else "/api/v1/auth/login"
            fun reject(change: (ObjectNode) -> Unit) {
                val copy = source.deepCopy()
                change(copy["paths"] as ObjectNode)
                assertThrows<AssertionError> {
                    if (common) verifyRoutes(copy, browser) else verifyRoutes(spec, copy)
                }
            }
            reject { it.remove(path) }
            reject { it.putObject(other).putObject("post") }
            reject {
                val methods = it[path] as ObjectNode
                methods.set<JsonNode>("put", methods.remove("get"))
            }
            reject { it.putObject("/unregistered").putObject("get") }
        }
    }

    @Test
    fun `사용자 목록은 현재 문서에서 시스템 명세로 연결되어야 한다`() {
        verifyHandlers(spec)
        for (prefix in listOf("", "../missing.yaml")) {
            val copy = spec.deepCopy()
            val schema = copy["paths"]["/auth/users"]["get"]["responses"]["200"].schema() as ObjectNode
            schema.put("\$ref", "$prefix#/components/schemas/UserList")
            assertThrows<AssertionError> { verifyHandlers(copy) }
        }
    }

    @Test
    fun `공통 컨트롤러의 모든 매핑을 한 번씩만 정의한다`() {
        verifyRoutes(spec)
        val existing = system["paths"].keys() + read("pdm/openapi.yaml")["paths"].keys()
        assertThat(spec["paths"].keys().intersect(existing)).isEmpty()
    }

    @Test
    fun `임시 사본에서 경로와 메서드와 응답 필드를 각각 빼면 서버 대조가 실패한다`() {
        val paths = spec.deepCopy()
        (paths["paths"] as ObjectNode).remove("/auth/me")
        assertThrows<AssertionError> { verifyRoutes(paths) }
        val methods = spec.deepCopy()
        (methods["paths"][groups] as ObjectNode).remove("post")
        assertThrows<AssertionError> { verifyRoutes(methods) }
        val fields = spec.deepCopy()
        val authMe = fields.at("/components/schemas/AuthMe")
        (authMe["properties"] as ObjectNode).remove("mustChangePassword")
        val required = authMe["required"] as ArrayNode
        required.remove(required.indexOfFirst { it.asText() == "mustChangePassword" })
        assertThrows<AssertionError> { verifyHandlers(fields) }
    }

    @Test
    fun `원본의 상태 코드와 파라미터 및 중첩 DTO가 실제 핸들러와 일치한다`() {
        verifyHandlers(spec)
    }

    private fun verifyHandlers(doc: JsonNode) {
        verifyRoutes(doc)
        operations(doc).forEach { (route, op) ->
            val handler = handlers.getValue(route)
            val path = route.substringAfter(" $base")
            val status = handler.getMethodAnnotation(ResponseStatus::class.java)?.code?.value() ?: 200
            val responses = op["responses"]
            assertThat(responses.keys().filter { it.startsWith("2") }).describedAs(route).containsExactly(status.toString())
            val response = responses[status.toString()]
            if (path in setOf("/auth/login", "/auth/logout", "/auth/password")) {
                val cookies = response.at("/headers/Set-Cookie")
                assertThat(cookies.path("\$ref").asText()).describedAs(route).isEqualTo("#/components/headers/AuthCookies")
                assertThat(cookies.resolve(doc).at("/schema/type").asText()).isEqualTo("string")
            }
            val function = handler.method.kotlinFunction!!
            if (status == 204) {
                assertThat(response.has("content")).isFalse()
            } else {
                verifyType(doc, response.schema(), function.returnType, route)
            }
            val params = op.path("parameters").map { it.resolve(doc) }
            val expected = Regex("\\{(\\w+)}").findAll(path).map { it.groupValues[1] }.toMutableSet()
            if (handler.methodParameters.any { it.parameterType == ExpectedVersion::class.java }) expected += "If-Match"
            handler.methodParameters.filter { it.hasParameterAnnotation(RequestParam::class.java) }.forEach {
                expected += it.parameter.name
                val limit = params.single { p -> p["name"].asText() == it.parameter.name }
                assertThat(limit["schema"]["default"].asText()).isEqualTo(it.getParameterAnnotation(RequestParam::class.java)!!.defaultValue)
            }
            assertThat(params.map { it["name"].asText() }).describedAs(route).containsExactlyInAnyOrderElementsOf(expected)
            params.forEach {
                if (it["name"].asText() in setOf("itemId", "userId")) {
                    assertThat(it.at("/schema/type").asText()).describedAs(route).isEqualTo("string")
                    assertThat(it.at("/schema/format").asText()).describedAs(route).isEqualTo("uuid")
                }
                val location = when (it["name"].asText()) {
                    "limit" -> "query"
                    "If-Match" -> "header"
                    else -> "path"
                }
                assertThat(it["in"].asText()).isEqualTo(location)
                assertThat(it["required"].booleanValue()).isEqualTo(location != "query")
            }
            val body = handler.methodParameters.singleOrNull { it.hasParameterAnnotation(RequestBody::class.java) }
            assertThat(op.has("requestBody")).describedAs(route).isEqualTo(body != null)
            if (body != null) {
                val request = op["requestBody"]
                assertThat(request["required"].booleanValue()).isEqualTo(body.getParameterAnnotation(RequestBody::class.java)!!.required)
                val schema = request.schema().resolve(doc)
                if (body.parameterType != JsonNode::class.java) {
                    verifyFields(doc, schema, body.parameterType.kotlin, route, request = true)
                } else if (path == setting) {
                    assertThat(schema["properties"].keys()).containsExactly("value")
                    assertThat(schema["required"].strings()).containsExactly("value")
                    assertThat(schema["additionalProperties"].booleanValue()).isFalse()
                    verifySettingValue(schema["properties"]["value"].resolve(doc))
                } else {
                    // JsonNode를 GroupInput/ItemInput으로 변환한다. POST에서만 code가 필수다.
                    val input = if (path == items || path == item) ItemInput::class else GroupInput::class
                    verifyFields(doc, schema, input, route, request = true)
                }
            }
        }
    }

    private fun verifyType(doc: JsonNode, node: JsonNode, type: KType, field: String) {
        val (owner, schema) = node.resolveWithDocument(doc)
        val klass = type.classifier as KClass<*>
        assertThat(schema.path("nullable").asBoolean()).describedAs(field).isEqualTo(type.isMarkedNullable)
        fun scalar(kind: String, format: String? = null) {
            assertThat(schema.path("type").asText()).describedAs(field).isEqualTo(kind)
            assertThat(schema.path("format").asText(null)).describedAs(field).isEqualTo(format)
        }
        when (klass) {
            Boolean::class -> scalar("boolean")
            Int::class -> scalar("integer", "int32")
            Long::class -> scalar("integer", "int64")
            Double::class -> scalar("number", "double")
            Instant::class -> scalar("string", "date-time")
            String::class -> when (field.substringAfterLast('.')) {
                "authMode" -> {
                    scalar("string")
                    assertThat(schema.path("enum").strings()).describedAs(field)
                        .containsExactlyInAnyOrder(ActorInterceptor.AUTH_MODE_SESSION, ActorInterceptor.AUTH_MODE_DEMO)
                }
                "id", "userId" -> scalar("string", "uuid")
                "password", "currentPassword", "newPassword" -> {
                    scalar("string", "password")
                    assertThat(schema["writeOnly"].booleanValue()).isTrue()
                }
                else -> scalar("string")
            }
            Any::class -> verifySettingValue(schema)
            Map::class -> {
                scalar("object")
                assertThat(schema["properties"].keys()).isEqualTo(SystemSettingKey.entries.map { it.name }.toSet())
                assertThat(schema.path("required").strings()).isEmpty()
                assertThat(schema["additionalProperties"].booleanValue()).isFalse()
            }
            List::class, ItemsResponse::class -> {
                val list = if (klass == List::class) schema else {
                    scalar("object")
                    assertThat(schema["properties"].keys()).containsExactly("items")
                    assertThat(schema["required"].strings()).containsExactly("items")
                    schema["properties"]["items"]
                }
                assertThat(list["type"].asText()).isEqualTo("array")
                verifyType(owner, list["items"], type.arguments.single().type!!, "$field[]")
            }
            else -> if (klass.java.isEnum) {
                scalar("string")
                assertThat(schema["enum"].strings()).isEqualTo(klass.java.enumConstants.map { it.toString() }.toSet())
            } else verifyFields(owner, schema, klass, field)
        }
    }

    private fun verifyFields(doc: JsonNode, schema: JsonNode, klass: KClass<*>, label: String, request: Boolean = false) {
        val fields = klass.primaryConstructor!!.parameters.associateBy { it.name!! }
        assertThat(schema["type"].asText()).isEqualTo("object")
        assertThat(schema["properties"].keys()).describedAs(label).isEqualTo(fields.keys)
        val required = fields.filterValues { !request || !it.type.isMarkedNullable }.keys.toMutableSet()
        if (request && label.startsWith("post ") && "code" in fields) required.add("code")
        assertThat(schema.path("required").strings()).describedAs(label).isEqualTo(required)
        fields.forEach { (name, parameter) ->
            val property = schema["properties"][name]
            // 코드 입력의 선택 boolean/int는 생략만 가능하며 명시적인 null은 거절한다.
            val optionalInput = request && (klass == GroupInput::class || klass == ItemInput::class)
            val nonNull = optionalInput && (name in required || name in setOf("active", "systemLocked", "sortOrder"))
            verifyType(doc, property, if (nonNull) parameter.type.withNullability(false) else parameter.type, "$label.$name")
        }
    }

    private fun verifySettingValue(schema: JsonNode) {
        assertThat(schema["oneOf"].map { it["\$ref"].asText() })
            .containsExactlyInAnyOrder("#/components/schemas/PageSize", "#/components/schemas/Notice")
    }

    @Test
    fun `인증 방식과 오류 참조는 경로별 접근 조건을 따른다`() {
        verifyAccessAndErrors(spec)
    }

    private fun verifyAccessAndErrors(doc: JsonNode) {
        val schemes = doc.at("/components/securitySchemes")
        assertThat(schemes["session"]["name"].asText()).isEqualTo(AuthCookieSupport.SESSION_COOKIE)
        assertThat(schemes["session"]["in"].asText()).isEqualTo("cookie")
        assertThat(schemes["csrf"]["name"].asText()).isEqualTo(AuthCookieSupport.CSRF_HEADER)
        assertThat(schemes["csrf"]["in"].asText()).isEqualTo("header")
        assertThat(schemes["demoUser"].resolve(doc)["name"].asText()).isEqualTo(ActorInterceptor.DEMO_USER_HEADER)
        val errors = mapOf(
            "400" to "InvalidInput", "401" to "Unauthenticated", "403" to "Forbidden",
            "404" to "NotFound", "409" to "Conflict", "500" to "InternalError",
        )
        verifyRoutes(doc)
        operations(doc).forEach { (route, op) ->
            val path = route.substringAfter(" $base")
            val method = route.substringBefore(' ')
            val access = when {
                path in setOf("/auth/mode", "/auth/login") -> "PUBLIC"
                path == "/auth/logout" -> "SESSION_OPTIONAL"
                path.startsWith("/admin/") -> "ADMIN"
                else -> "USER"
            }
            assertThat(op["x-access"].asText()).describedAs(route).isEqualTo(access)
            val session = if (method == "get") setOf("session") else setOf("session", "csrf")
            val security = when (access) {
                "PUBLIC" -> emptySet()
                "SESSION_OPTIONAL" -> setOf(emptySet(), session)
                else -> setOf(session, setOf("demoUser"))
            }
            assertThat((op["security"] ?: doc["security"]).map { it.keys() }.toSet()).describedAs(route).isEqualTo(security)
            val expected = buildSet {
                add("500")
                if (path != "/auth/mode") add("401")
                if (access == "ADMIN" || path in setOf("/auth/password", "/auth/logout")) add("403")
                if (op.has("requestBody") || path.endsWith("/errors") || path.endsWith("/slow-requests")) add("400")
                if ('{' in path) add("404")
                // ActorInterceptor는 보호 경로의 GET에서도 세션 최종 접속 시각을 갱신할 수 있다.
                if (access == "USER" || access == "ADMIN") add("409")
                if (authWrites[path] == method) add("409")
                if (method != "get" && (path.startsWith(groups) || path == setting)) add("409")
            }
            val responses = op["responses"]
            assertThat(responses.keys().filterNot { it.startsWith("2") }.toSet()).describedAs(route).isEqualTo(expected)
            expected.forEach {
                assertThat(responses[it]["\$ref"].asText()).isEqualTo("../openapi.yaml#/components/responses/${errors[it]}")
                assertThat(responses[it].resolve(doc).schema()["\$ref"].asText()).isEqualTo("#/components/schemas/Error")
            }
        }
    }

    @Test
    fun `인증 쓰기별 충돌 응답을 하나씩 제거한 사본을 거부한다`() {
        verifyAccessAndErrors(spec)
        for ((path, method) in authWrites) {
            val copy = spec.deepCopy()
            (copy["paths"][path][method]["responses"] as ObjectNode).remove("409")
            assertThrows<AssertionError> { verifyAccessAndErrors(copy) }
        }
    }

    @Test
    fun `보호 조회와 캐시 작업별 409 누락 및 공개 인증 모드의 잘못된 409를 검출한다`() {
        verifyAccessAndErrors(spec)
        val reads = listOf(
            "/auth/me", "/auth/users", "/admin/monitoring/summary", "/admin/monitoring/errors",
            "/admin/monitoring/slow-requests", "/admin/cache/stats", "/codes/{groupCode}", groups, items,
            "/settings/public", "/admin/settings",
        )
        val cacheActions = listOf("/admin/cache/evict", "/admin/cache/warmup")
        for ((method, paths) in mapOf("get" to reads, "post" to cacheActions)) {
            for (path in paths) {
                val copy = spec.deepCopy()
                (copy["paths"][path][method]["responses"] as ObjectNode).remove("409")
                val error = assertThrows<AssertionError> { verifyAccessAndErrors(copy) }
                assertThat(error.message).contains("$method $base$path")
            }
        }
        val mode = spec.deepCopy()
        val responses = mode["paths"]["/auth/mode"]["get"]["responses"] as ObjectNode
        responses.set<JsonNode>("409", mode["paths"]["/auth/login"]["post"]["responses"]["409"])
        assertThrows<AssertionError> { verifyAccessAndErrors(mode) }
    }

    @Test
    fun `세션 방식과 항목 ID 형식과 로그인 쿠키 선언의 변경을 각각 검출한다`() {
        verifyHandlers(spec)
        val modes = spec.deepCopy()
        val values = modes.at("/components/schemas/AuthMe/properties/authMode/enum") as ArrayNode
        values.remove(values.indexOfFirst { it.asText() == ActorInterceptor.AUTH_MODE_SESSION })
        assertThrows<AssertionError> { verifyHandlers(modes) }
        val ids = spec.deepCopy()
        (ids.at("/components/parameters/ItemId/schema") as ObjectNode).put("format", "date")
        assertThrows<AssertionError> { verifyHandlers(ids) }
        val headers = spec.deepCopy()
        (headers.at("/paths/~1auth~1login/post/responses/200/headers") as ObjectNode).remove("Set-Cookie")
        assertThrows<AssertionError> { verifyHandlers(headers) }
    }

    @Test
    fun `브라우저 오류 접수와 관리자 조회의 인증 및 응답을 전용 명세와 대조한다`() {
        verifyRoutes(spec)
        val schemes = browser.at("/components/securitySchemes")
        for ((key, location, name) in listOf(
            Triple("session", "cookie", AuthCookieSupport.SESSION_COOKIE),
            Triple("csrf", "header", AuthCookieSupport.CSRF_HEADER),
            Triple("demo", "header", ActorInterceptor.DEMO_USER_HEADER),
        )) {
            assertThat(schemes[key]["type"].asText()).isEqualTo("apiKey")
            assertThat(schemes[key]["in"].asText()).isEqualTo(location)
            assertThat(schemes[key]["name"].asText()).isEqualTo(name)
        }
        val ops = operations(browser)
        val post = ClientErrorController.CLIENT_ERRORS_PATH.removePrefix(base)
        val list = ClientErrorController.CLIENT_ERRORS_ADMIN_PATH.removePrefix(base)
        val report = mapOf("kind" to "JS", "screen" to "WBS", "version" to "dev", "name" to "TypeError")
        val errors = mapOf("400" to "Invalid", "401" to "Unauthenticated", "403" to "Forbidden", "409" to "SessionConflict")
        for ((route, statuses) in mapOf(
            "post $base$post" to setOf("202", "413", "429", "503"),
            "get $base$list" to setOf("200"),
        )) {
            val op = ops.getValue(route)
            val session = if (route.startsWith("post ")) setOf("session", "csrf") else setOf("session")
            assertThat(op["security"].map { it.keys() }).containsExactlyInAnyOrder(session, setOf("demo"))
            val responses = op["responses"]
            assertThat(responses.keys()).isEqualTo(errors.keys + statuses)
            errors.forEach { (status, type) ->
                assertThat(responses[status]["\$ref"].asText()).isEqualTo("#/components/responses/$type")
                val schema = responses[status].resolve(browser).schema()
                assertThat(schema["\$ref"].asText()).isEqualTo("../openapi.yaml#/components/schemas/Error")
                schema.resolve(browser)
            }
        }
        val postOp = ops.getValue("post $base$post")
        val request = postOp["requestBody"]
        assertThat(postOp.at("/responses/202").has("content")).isFalse()
        assertThat(request.schema()["\$ref"].asText()).isEqualTo("#/components/schemas/ClientErrorReport")
        assertThat(request["required"].asBoolean()).isTrue()
        assertThat(request.schema().resolve(browser)["required"].strings()).isEqualTo(report.keys)
        send("POST", post, 401, report)
        send("POST", post, 403, report, adminSession, csrf = false)
        send("POST", post, 400, report - "kind", adminSession)
        val accepted = send("POST", post, 202, report, adminSession)
        assertThat(accepted.contentAsByteArray).isEmpty()
        send("POST", post, 202, report, demo = user.login)
        send("GET", list, 401)
        send("GET", list, 403, demo = user.login)
        send("GET", "$list?limit=0", 400, session = adminSession)
        val result = send("GET", list, 200, session = adminSession).json()
        val response = ops.getValue("get $base$list")["responses"]["200"].schema()
        assertThat(response["\$ref"].asText()).isEqualTo("#/components/schemas/ClientErrorList")
        val schema = response.resolve(browser)
        assertThat(result.keys()).isEqualTo(schema["required"].strings())
        val event = schema.at("/properties/items/items").resolve(browser)
        assertThat(result["items"].first().keys()).isEqualTo(event["required"].strings())
    }

    private fun syntheticPassword() = UUID.randomUUID().toString() + "a1"
    private val password = syntheticPassword()
    private val admin by lazy { users.create("a-${UUID.randomUUID()}", "관리자", SystemRole.ADMIN) }
    private val user by lazy { users.create("u-${UUID.randomUUID()}", "사용자") }

    private class Session(val cookie: Cookie, val csrf: String)
    private val adminSession by lazy {
        auth.ensureCredentialIfAbsent(admin.id, password)
        val result = auth.login(admin.login, password)
        Session(Cookie(AuthCookieSupport.SESSION_COOKIE, result.sessionToken), result.csrfToken)
    }

    private fun MockHttpServletResponse.session(): Session {
        fun cookieValue(name: String) = getHeaders("Set-Cookie").single { it.startsWith("$name=") }
            .substringAfter('=').substringBefore(';')
        return Session(Cookie("PLM_SESSION", cookieValue("PLM_SESSION")), cookieValue("PLM_CSRF"))
    }

    private fun MockHttpServletResponse.json(): JsonNode = mapper.readTree(contentAsByteArray)

    private fun send(
        method: String, url: String, status: Int, body: Map<String, Any?>? = null,
        session: Session? = null, demo: String? = null, version: Long? = null, csrf: Boolean = true,
        ifMatch: String? = version?.let { "\"$it\"" },
    ): MockHttpServletResponse {
        val req = request(HttpMethod.valueOf(method), base + url)
        if (body != null) req.contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body))
        if (demo != null) req.header("X-Demo-User", demo)
        if (ifMatch != null) req.header("If-Match", ifMatch)
        if (session != null) {
            req.cookie(session.cookie)
            if (csrf && method != "GET") req.header("X-CSRF-Token", session.csrf)
        }
        val response = mvc.perform(req).andReturn().response
        assertThat(response.status).describedAs("$method $url").isEqualTo(status)
        if (status == 204) assertThat(response.contentAsByteArray).isEmpty()
        if (status >= 400) {
            val error = response.json()
            assertThat(error.keys()).isEqualTo(system.at("/components/schemas/Error/required").strings())
            assertThat(error["traceId"].asText()).isEqualTo(response.getHeader("X-Trace-Id"))
            assertThat(error["violations"].isArray).isTrue()
            val code = ErrorCode.valueOf(error["code"].asText())
            assertThat(code.httpStatus).isEqualTo(status)
        }
        return response
    }

    @Test
    fun `로그인과 변경 및 로그아웃에서 세션과 CSRF 적용 조건을 확인한다`() {
        auth.ensureCredentialIfAbsent(user.id, password)
        val credentials = mapOf("login" to user.login, "password" to password)
        send("GET", "/auth/mode", 200)
        send("POST", "/auth/login", 400, credentials - "password")
        send("POST", "/auth/login", 401, credentials + ("password" to syntheticPassword()))
        val login = send("POST", "/auth/login", 200, credentials)
        val session = login.session()
        assertThat(login.json()["authMode"].asText()).isEqualTo(ActorInterceptor.AUTH_MODE_SESSION)
        for (url in listOf("/auth/users", "/auth/me", "/settings/public", "/codes/DOC_TYPE")) {
            send("GET", url, 401)
            send("GET", url, 200, session = session)
        }
        val demo = send("GET", "/auth/me", 200, demo = user.login).json()
        assertThat(demo["authMode"].asText()).isEqualTo(ActorInterceptor.AUTH_MODE_DEMO)
        val change = mapOf("currentPassword" to password, "newPassword" to syntheticPassword())
        send("PUT", "/auth/password", 401, change)
        send("PUT", "/auth/password", 403, change, session, csrf = false)
        send("PUT", "/auth/password", 400, change - "currentPassword", session)
        val rotated = send("PUT", "/auth/password", 200, change, session).session()
        send("GET", "/auth/me", 401, session = session, demo = user.login)
        send("POST", "/auth/logout", 403, session = rotated, csrf = false)
        send("POST", "/auth/logout", 204, session = rotated)
        send("GET", "/auth/me", 401, session = rotated)
        send("POST", "/auth/logout", 204)
    }

    @Test
    fun `사용자 행 잠금 경합은 네 인증 쓰기에서 모두 409 LOCK_CONFLICT다`() {
        auth.ensureCredentialIfAbsent(user.id, password)
        val credentials = mapOf("login" to user.login, "password" to password)
        val session = send("POST", "/auth/login", 200, credentials).session()
        val change = mapOf("currentPassword" to password, "newPassword" to syntheticPassword())
        val administrator = adminSession
        // 잠금 트랜잭션을 일시 중단해 MockMvc 요청은 별도 연결에서 실행한다.
        val independent = TransactionTemplate(transactions).apply {
            propagationBehavior = TransactionDefinition.PROPAGATION_NOT_SUPPORTED
        }
        TransactionTemplate(transactions).executeWithoutResult {
            checkNotNull(userRows.findByIdForUpdate(user.id))
            independent.executeWithoutResult {
                val results = listOf(
                    send("POST", "/auth/login", 409, credentials),
                    send("POST", "/auth/logout", 409, session = session),
                    send("PUT", "/auth/password", 409, change, session),
                    send("POST", reset.replace("{userId}", user.id), 409, change - "currentPassword", administrator),
                )
                results.forEach { assertThat(it.json()["code"].asText()).isEqualTo("LOCK_CONFLICT") }
            }
        }
    }

    @Test
    fun `세션 최종 접속 갱신이 막히면 보호 조회와 캐시 쓰기만 잠금 충돌을 반환한다`() {
        val session = adminSession
        val id = checkNotNull(auth.authenticateSession(session.cookie.value)).sessionId
        val tx = TransactionTemplate(transactions)
        val independent = TransactionTemplate(transactions).apply {
            propagationBehavior = TransactionDefinition.PROPAGATION_NOT_SUPPORTED
        }
        fun protectedRequests(status: Int) {
            for ((method, path) in listOf("GET" to "/auth/me", "POST" to "/admin/cache/warmup")) {
                val response = send(method, path, status, session = session)
                if (status == 409) assertThat(response.json()["code"].asText()).isEqualTo("LOCK_CONFLICT")
            }
        }
        protectedRequests(200)
        val previous = sessionRows.findById(id).orElseThrow().lastSeenAt.minusSeconds(301)
        tx.executeWithoutResult { check(sessionRows.updateLastSeen(id, previous) == 1) }
        tx.executeWithoutResult {
            // 다른 연결은 커밋된 이전 시각을 읽지만 같은 세션 행의 UPDATE에서는 대기한다.
            check(sessionRows.updateLastSeen(id, previous.plusSeconds(1)) == 1)
            independent.executeWithoutResult {
                send("GET", "/auth/mode", 200, session = session)
                send("GET", "/auth/me", 200, demo = admin.login)
                protectedRequests(409)
            }
            it.setRollbackOnly()
        }
        protectedRequests(200)
        assertThat(sessionRows.findById(id).orElseThrow().lastSeenAt).isAfter(previous)
    }

    // 동일한 유효 입력을 익명, 일반 사용자, CSRF 없는 관리자, 정상 관리자 순서로 보낸다.
    private fun adminCall(
        method: String, path: String, url: String = path, body: Map<String, Any?>? = null,
        version: Long? = null, status: Int = 200,
    ): MockHttpServletResponse {
        val op = spec["paths"][path][method.lowercase()]
        assertThat(op["x-access"].asText()).isEqualTo("ADMIN")
        send(method, url, 401, body, version = version)
        send(method, url, 403, body, demo = user.login, version = version)
        if (method != "GET") {
            send(method, url, 403, body, adminSession, version = version, csrf = false)
            if (version != null) {
                for ((header, violation) in listOf(null to "IF_MATCH_REQUIRED", "*" to "IF_MATCH_INVALID")) {
                    val error = send(method, url, 400, body, adminSession, ifMatch = header).json()
                    assertThat(error["code"].asText()).isEqualTo("INVALID_INPUT")
                    assertThat(error.at("/violations/0/code").asText()).isEqualTo(violation)
                }
            }
            val schema = op["requestBody"].schema().resolve()
            schema.path("required").forEach {
                send(method, url, 400, body!! - it.asText(), adminSession, version = version)
            }
        }
        return send(method, url, status, body, adminSession, version = version)
    }

    @Test
    fun `관리자 초기화와 일반 사용자 로그인에서 비밀번호 규칙과 변경 표시를 확인한다`() {
        val url = reset.replace("{userId}", user.id)
        val newPassword = schemas["NewPassword"]
        assertThat(newPassword["minLength"].intValue()).isEqualTo(PasswordHasher.MIN_LENGTH)
        assertThat(newPassword["x-max-utf8-bytes"].intValue()).isEqualTo(PasswordHasher.MAX_UTF8_BYTES)
        val policy = Regex(newPassword["pattern"].asText())
        assertThat(policy.containsMatchIn(password)).isTrue()
        assertThat(policy.containsMatchIn("0".repeat(12))).isFalse()
        send("POST", url, 400, mapOf("newPassword" to "0".repeat(12)), adminSession)
        adminCall("POST", reset, url, mapOf("newPassword" to password), status = 204)
        val login = send("POST", "/auth/login", 200, mapOf("login" to user.login, "password" to password))
        assertThat(login.json()["mustChangePassword"].booleanValue()).isTrue()
    }

    @Test
    fun `모니터링 한도와 캐시 대상의 경계 및 권한을 비교한다`() {
        val limit = spec.at("/components/parameters/Limit/schema")
        adminCall("GET", "/admin/monitoring/summary")
        for (list in listOf("errors", "slow-requests")) {
            val path = "/admin/monitoring/$list"
            adminCall("GET", path)
            for (bound in listOf("minimum", "maximum")) {
                val n = limit[bound].intValue()
                send("GET", "$path?limit=$n", 200, session = adminSession)
                val outside = if (bound == "minimum") n - 1 else n + 1
                send("GET", "$path?limit=$outside", 400, session = adminSession)
            }
        }
        assertThat(schemas["Provider"]["enum"].strings()).isEqualTo(CacheProviderType.entries.map { it.name.lowercase() }.toSet())
        val names = PlmCacheNames.ALL_SET
        assertThat(schemas["CacheName"]["enum"].strings()).isEqualTo(names)
        assertThat(schemas["Target"]["enum"].strings()).isEqualTo(names + "ALL")
        val target = schemas["CacheTarget"]["properties"]["cacheName"]
        assertThat(target["enum"].map { it.textValue() }.toSet()).isEqualTo(names + setOf(null))
        val stats = adminCall("GET", "/admin/cache/stats").json()
        assertThat(stats["caches"].map { it["name"].asText() }.toSet()).isEqualTo(names)
        for (action in listOf("evict", "warmup")) {
            val path = "/admin/cache/$action"
            assertThat(adminCall("POST", path).json()["target"].asText()).isEqualTo("ALL")
            send("POST", path, 400, mapOf("cacheName" to "ALL"), adminSession)
            val one = send("POST", path, 200, mapOf("cacheName" to names.first()), adminSession)
            assertThat(one.json()["target"].asText()).isEqualTo(names.first())
        }
    }

    @Test
    fun `If-Match와 코드 입력 형식은 서버가 허용하는 경계와 일치한다`() {
        val match = spec.at("/components/parameters/IfMatch/schema")
        assertThat(match["type"].asText()).isEqualTo("string")
        val pattern = Regex(match["pattern"].asText())
        for (tag in listOf("\"0\"", "\"123\"", "1", "\"01\"", "*", "W/\"1\"", "\"1\", \"2\"")) {
            assertThat(pattern.matches(tag)).isEqualTo(runCatching { ExpectedVersion.parse(tag) }.isSuccess)
        }
        val names = mapOf("nameKo" to "분류", "nameEn" to "Category")
        val input = schemas["InputCode"]
        val update = schemas["OptionalCode"]
        assertThat(input["pattern"]).isEqualTo(update["pattern"])
        assertThat(input["maxLength"]).isEqualTo(update["maxLength"])
        val max = input["maxLength"].intValue()
        for (code in listOf("a".repeat(max), "a".repeat(max + 1), "-abc", "z_1.a-b", "a!")) {
            val accepted = code.length <= max && Regex(input["pattern"].asText()).matches(code)
            send("POST", groups, if (accepted) 201 else 400, names + ("code" to code), adminSession)
        }
    }

    @Test
    fun `그룹과 항목의 생성 필수값과 수정 버전 및 JSON 형식을 비교한다`() {
        val names = mapOf("nameKo" to "분류", "nameEn" to "Category")
        val key = "G-${UUID.randomUUID()}".uppercase()
        val path = "$groups/$key"
        adminCall("GET", groups)
        val create = names + ("code" to key)
        adminCall("POST", groups, body = create, status = 201)
        send("POST", groups, 409, create, adminSession)
        adminCall("PUT", group, path, names + ("description" to "수정"), version = 0)
        adminCall("GET", items, "$path/items")
        val row = adminCall("POST", items, "$path/items", names + ("code" to "A"), status = 201).json()
        val itemUrl = "$path/items/${row["id"].asText()}"
        send("PUT", itemUrl, 400, names + ("extraJson" to "{}{}"), adminSession, version = 0)
        send("PUT", itemUrl, 400, names + ("sortOrder" to "1"), adminSession, version = 0)
        adminCall("PUT", item, itemUrl, names + ("sortOrder" to 1), version = 0)
        for (url in listOf(path, itemUrl)) {
            val stale = send("PUT", url, 409, names, adminSession, version = 0)
            assertThat(stale.json()["code"].asText()).isEqualTo("STALE_VERSION")
        }
        send("GET", "/codes/$key", 200, demo = user.login)
        send("GET", "/codes/not-found", 404, demo = user.login)
    }

    @Test
    fun `설정은 키별 값 범위를 지키고 인증 공개 응답에는 공개된 값만 담는다`() {
        val list = adminCall("GET", "/admin/settings").json()["items"]
        val visible = send("GET", "/settings/public", 200, demo = user.login).json()
        assertThat(visible.keys()).isEqualTo(list.filter { it["isPublic"].booleanValue() }.map { it["key"].asText() }.toSet())
        assertThat(visible.keys()).isEqualTo(SystemSettingKey.entries.map { it.name }.toSet())
        for (row in list) {
            val key = row["key"].asText()
            val url = "/admin/settings/$key"
            val version = row["version"].longValue()
            assertThat(visible[key]).isEqualTo(row["value"])
            val schema = schemas["PublicSettings"]["properties"][key].resolve()
            val number = key == "UI_DEFAULT_PAGE_SIZE"
            assertThat(schema["type"].asText()).isEqualTo(if (number) "integer" else "string")
            assertThat(row["valueType"].asText()).isEqualTo(if (number) "INTEGER" else "STRING")
            val max = schema[if (number) "maximum" else "maxLength"].intValue()
            val valid = mapOf("value" to if (number) max else "가".repeat(max))
            val invalid = if (number) listOf(max + 1, "20", 20.5) else listOf("가".repeat(max + 1), 10)
            for (value in invalid) send("PUT", url, 400, mapOf("value" to value), adminSession, version = version)
            send("PUT", url, 400, valid + ("isPublic" to false), adminSession, version = version)
            val saved = adminCall("PUT", setting, url, valid, version).json()
            assertThat(saved["value"]).isEqualTo(mapper.valueToTree<JsonNode>(valid["value"]))
            val stale = send("PUT", url, 409, valid, adminSession, version = version)
            assertThat(stale.json()["code"].asText()).isEqualTo("STALE_VERSION")
            if (number) {
                val min = schema["minimum"].intValue()
                val next = saved["version"].longValue()
                send("PUT", url, 400, mapOf("value" to min - 1), adminSession, version = next)
                send("PUT", url, 200, mapOf("value" to min), adminSession, version = next)
            }
        }
    }
}
