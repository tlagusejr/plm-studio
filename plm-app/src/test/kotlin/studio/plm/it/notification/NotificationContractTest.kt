package studio.plm.it.notification

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.method.HandlerMethod
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.app.notification.NotificationController
import studio.plm.app.notification.NotificationList
import studio.plm.app.notification.UnreadCount
import studio.plm.core.notification.CoreNotificationOutbox
import studio.plm.core.notification.NotificationCategory
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.notification.NotificationService
import studio.plm.core.notification.NotificationView
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.PdmRefs
import studio.plm.pms.api.PmsRefs
import java.io.File
import kotlin.reflect.KClass
import kotlin.reflect.full.primaryConstructor

/** docs/common/notifications.yaml이 실제 경로·DTO·제한값과 어긋나면 실패한다. */
@Suppress("UNCHECKED_CAST")
@PdmIntegrationTest
class NotificationContractTest {
    @Autowired
    @Qualifier("requestMappingHandlerMapping")
    lateinit var mappings: RequestMappingHandlerMapping

    private val file = File(System.getProperty("plm.repo.root"), "docs/common/notifications.yaml")
    private val spec = load(file)
    private val schemas = (spec["components"] as Map<String, Any?>)["schemas"] as Map<String, Map<String, Any?>>
    private val operations = (spec["paths"] as Map<String, Map<String, Any?>>).flatMap { (path, item) ->
        item.map { (method, body) -> "$method $path" to body as Map<String, Any?> }
    }.toMap()

    @Test
    fun `경로와 성공 상태가 컨트롤러와 같다`() {
        val handlers = mappings.handlerMethods.filterValues { it.beanType == NotificationController::class.java }
        val actual = handlers.entries.associate { (info, handler) ->
            val method = info.methodsCondition.methods.single().name.lowercase()
            "$method ${info.patternValues.single().removePrefix("/api/v1")}" to handler
        }
        assertThat(operations.keys).containsExactlyInAnyOrderElementsOf(actual.keys)
        operations.forEach { (key, body) ->
            assertThat(success(body)).describedAs(key).isEqualTo(actual.getValue(key).successStatus())
        }
    }

    @Test
    fun `인증과 CSRF와 오류 응답을 빠짐없이 적는다`() {
        assertThat(spec["security"]).isEqualTo(listOf(mapOf("session" to emptyList<Any>()), mapOf("demoUser" to emptyList<Any>())))
        operations.forEach { (key, body) ->
            val errors = (body["responses"] as Map<String, Any?>).keys.filter { it >= "400" }
            val expected = mutableListOf("401", "409", "500")
            if (key.startsWith("post")) expected += "403"
            if ("{id}" in key) expected += "404"
            if (key == "get /notifications") expected += "400"
            assertThat(errors).describedAs(key).containsExactlyInAnyOrderElementsOf(expected)
            val csrf = (body["security"] as? List<Map<String, Any?>>).orEmpty().any { it.keys == setOf("session", "csrf") }
            assertThat(csrf).describedAs(key).isEqualTo(key.startsWith("post"))
        }
        assertThat((spec["info"] as Map<String, Any?>)["description"] as String).contains("409 LOCK_CONFLICT", "조회 GET을 포함한")
    }

    @Test
    fun `모든 경로가 화면의 사용자 ID를 선택 헤더로 받는다`() {
        operations.forEach { (key, body) ->
            assertThat(body["parameters"] as List<Map<String, Any?>>).describedAs(key).contains(mapOf("\$ref" to "#/components/parameters/ExpectedUser"))
        }
        val header = ((spec["components"] as Map<String, Any?>)["parameters"] as Map<String, Map<String, Any?>>).getValue("ExpectedUser")
        assertThat(header).containsEntry("name", NotificationController.EXPECTED_USER_HEADER).containsEntry("in", "header").containsEntry("required", false)
    }

    @Test
    fun `응답 필드와 제한값과 분류가 코드와 같다`() {
        assertSameFields("Notification", NotificationView::class)
        assertSameFields("NotificationList", NotificationList::class)
        assertSameFields("UnreadCount", UnreadCount::class)

        val limit = (operations.getValue("get /notifications")["parameters"] as List<Map<String, Any?>>).single { "name" in it }
        val schema = limit["schema"] as Map<String, Any?>
        assertThat(limit["name"]).isEqualTo("limit")
        assertThat(schema["minimum"]).isEqualTo(1)
        assertThat(schema["maximum"]).isEqualTo(NotificationService.MAX_LIMIT)
        assertThat(schema["default"]).isEqualTo(NotificationService.DEFAULT_LIMIT)
        val declared = NotificationController::class.java.methods.single { it.name == "list" }.parameters.single { it.isAnnotationPresent(RequestParam::class.java) }
        assertThat(declared.getAnnotation(RequestParam::class.java).defaultValue).isEqualTo("${NotificationService.DEFAULT_LIMIT}")

        val fields = schemas.getValue("Notification")["properties"] as Map<String, Map<String, Any?>>
        assertThat(fields.getValue("category")["enum"]).isEqualTo(NotificationCategory.entries.map { it.name })
        assertThat(fields.getValue("title")["maxLength"]).isEqualTo(CoreNotificationOutbox.MAX_TITLE)
        assertThat(fields.getValue("message")["maxLength"]).isEqualTo(CoreNotificationOutbox.MAX_MESSAGE)
        assertThat(fields.getValue("targetModule")["enum"]).isEqualTo(listOf(PmsRefs.scope("s").module, PdmRefs.scope("s").module))
        val types = listOf(PmsRefs.project("t"), PmsRefs.task("t"), PmsRefs.deliverable("t"), PmsRefs.ticket("t")).map { it.entityType }
        assertThat(fields.getValue("targetType")["enum"] as List<String>).contains(NotificationOutbox.TARGET_APPROVAL).containsAll(types)
        assertThat(fields.filterValues { it["nullable"] == true }.keys).containsExactly("readAt")
    }

    @Test
    fun `모든 참조가 이 파일이나 공통 명세에 있다`() {
        val refs = mutableSetOf<String>()
        fun walk(node: Any?) {
            when (node) {
                is Map<*, *> -> node.forEach { (key, value) -> if (key == "\$ref") refs += value as String else walk(value) }
                is List<*> -> node.forEach(::walk)
            }
        }
        walk(spec)
        assertThat(refs).isNotEmpty()
        refs.forEach { ref ->
            val (path, pointer) = ref.split("#/")
            val root = if (path.isEmpty()) spec else load(file.resolveSibling(path))
            val target = pointer.split("/").fold(root as Any?) { node, key -> (node as? Map<String, Any?>)?.get(key) }
            assertThat(target).describedAs(ref).isNotNull()
        }
    }

    private fun load(source: File): Map<String, Any?> = source.reader(Charsets.UTF_8).use {
        Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load(it)
    }

    private fun success(body: Map<String, Any?>): Int = (body["responses"] as Map<String, Any?>).keys.single { it < "300" }.toInt()

    private fun HandlerMethod.successStatus(): Int = getMethodAnnotation(ResponseStatus::class.java)?.value?.value() ?: 200

    private fun assertSameFields(schema: String, type: KClass<*>) {
        val fields = type.primaryConstructor!!.parameters.map { it.name!! }
        assertThat((schemas.getValue(schema)["properties"] as Map<String, Any?>).keys).describedAs(schema).containsExactlyInAnyOrderElementsOf(fields)
        assertThat(schemas.getValue(schema)["required"] as List<String>).describedAs(schema).containsExactlyInAnyOrderElementsOf(fields)
    }
}
