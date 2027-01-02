package studio.plm.it.core

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.ApprovalStepStatus
import studio.plm.core.approval.ApprovalStepView
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ViolationCode
import studio.plm.core.audit.AuditView
import studio.plm.core.link.ModuleLinkView
import studio.plm.core.link.PinPolicy
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserView
import studio.plm.it.common.ApiAccessContract
import studio.plm.pms.api.ApprovalResponse
import studio.plm.pms.api.DeliverableStatus
import studio.plm.pms.api.GateStage
import studio.plm.pms.api.GateStatus
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.ProjectStatus
import studio.plm.pms.gate.GateBaselineItem
import studio.plm.pms.gate.GateBaselineResponse
import studio.plm.pms.gate.GatePatch
import studio.plm.pms.gate.GatePdmBaselineItem
import studio.plm.pms.gate.GatePdmBaselineResponse
import studio.plm.pms.gate.GatePdmTargetCreate
import studio.plm.pms.gate.GatePdmTargetView
import studio.plm.pms.gate.GatePdmTargetsResponse
import studio.plm.pms.gate.GateResponse
import studio.plm.pms.project.ProjectAuditResponse
import java.io.File
import kotlin.reflect.KClass
import kotlin.reflect.full.primaryConstructor

/** docs/openapi.yaml이 설계 §3의 경로를 모두 담고 코드의 enum·DTO와 어긋나지 않는지 확인한다. */
@Suppress("UNCHECKED_CAST")
class OpenApiContractTest {
    private val mapper: ObjectMapper = jacksonObjectMapper()
    private val spec: Map<String, Any?> = File(System.getProperty("plm.repo.root"), "docs/openapi.yaml").reader(Charsets.UTF_8).use {
        Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load(it)
    }
    private val paths = spec["paths"] as Map<String, Map<String, Any?>>
    private val schemas = (spec["components"] as Map<String, Any?>)["schemas"] as Map<String, Map<String, Any?>>

    @Test
    fun `설계 3장의 모든 경로와 메서드를 담는다`() {
        val p = "/projects/{projectId}"
        val expected = setOf(
            "get /demo/users", "get /me", "get /dashboard",
            "get /projects", "post /projects", "get $p", "patch $p", "post $p/cancel", "put $p/owner",
            "get $p/members", "put $p/members/{userId}", "delete $p/members/{userId}",
            "get $p/gates", "patch $p/gates/{gateId}", "get $p/gates/{gateId}/check", "get $p/gates/{gateId}/baseline",
            "post $p/gates/{gateId}/submit",
            "get $p/gates/{gateId}/pdm-targets", "post $p/gates/{gateId}/pdm-targets",
            "delete $p/gates/{gateId}/pdm-targets/{targetId}",
            "get $p/wbs", "post $p/tasks", "patch $p/tasks/{taskId}", "delete $p/tasks/{taskId}",
            "post $p/dependencies", "delete $p/dependencies/{dependencyId}",
            "get $p/deliverables", "post $p/deliverables", "patch $p/deliverables/{deliverableId}",
            "get $p/deliverables/{deliverableId}/revisions", "post $p/deliverables/{deliverableId}/revisions",
            "post $p/deliverables/{deliverableId}/revisions/{revisionId}/submit",
            "get /approvals", "get /approvals/{approvalId}",
            "post /approvals/{approvalId}/approve", "post /approvals/{approvalId}/reject", "post /approvals/{approvalId}/withdraw",
            "get $p/tickets", "post $p/tickets", "patch $p/tickets/{ticketId}",
            "get $p/audit", "get $p/links",
            "get /admin/users", "post /admin/users", "put /admin/users/{userId}/role", "put /admin/users/{userId}/active",
            "get /admin/users/{userId}/work", "get /admin/audit",
        )
        assertThat(operations().map { "${it.method} ${it.path}" }).containsExactlyInAnyOrderElementsOf(expected)
    }

    @Test
    fun `기존 프로젝트의 모든 쓰기는 If-Match를 요구하고 조회와 최초 생성은 요구하지 않는다`() {
        operations().forEach { op ->
            val refs = (op.body["parameters"] as? List<Map<String, Any?>>).orEmpty().mapNotNull { it["\$ref"] }
            val needsVersion = op.method != "get" && op.path != "/projects" && op.path != "/admin/users"
            assertThat("#/components/parameters/IfMatch" in refs).describedAs("${op.method} ${op.path}").isEqualTo(needsVersion)
            val statuses = (op.body["responses"] as Map<String, Any?>).keys
            if (needsVersion) assertThat(statuses).describedAs("${op.method} ${op.path}").contains("400", "401", "403", "404", "409")
        }
    }

    @Test
    fun `인증 방식과 조회의 잠금 충돌은 실제 접근 규칙을 따른다`() {
        val doc = mapper.valueToTree<ObjectNode>(spec)
        ApiAccessContract.verifyProtected(doc, PUBLIC)
        doc["paths"].properties().filter { (path, item) -> item.has("get") && "get $path" !in PUBLIC }.forEach { (path, _) ->
            val copy = doc.deepCopy()
            (copy["paths"][path]["get"]["responses"] as ObjectNode).remove("409")
            assertThat(assertThrows<AssertionError> { ApiAccessContract.verifyProtected(copy, PUBLIC) }).hasMessageContaining("get $path")
        }
        val write = doc.deepCopy()
        (write["paths"]["/projects"]["post"] as ObjectNode).remove("security")
        assertThat(assertThrows<AssertionError> { ApiAccessContract.verifyProtected(write, PUBLIC) }).hasMessageContaining("post /projects")
    }

    @Test
    fun `모든 참조가 존재하고 값이 빠진 설명이 없다`() {
        val refs = mutableSetOf<String>()
        walk(spec) { key, value ->
            if (key == "\$ref") refs += value as String
            if (key == "description" || key == "summary" || key == "message") assertThat(value).describedAs(key).isNotNull()
        }
        assertThat(refs).isNotEmpty()
        refs.forEach { ref ->
            val target = ref.removePrefix("#/").split("/").fold(spec as Any?) { node, key -> (node as? Map<String, Any?>)?.get(key) }
            assertThat(target).describedAs(ref).isNotNull()
        }
    }

    @Test
    fun `enum이 코드와 정확히 같다`() {
        mapOf(
            "ErrorCode" to ErrorCode.entries, "ViolationCode" to ViolationCode.entries, "SystemRole" to SystemRole.entries,
            "ProjectRole" to ProjectRole.entries, "ProjectStatus" to ProjectStatus.entries, "GateStage" to GateStage.entries,
            "GateStatus" to GateStatus.entries, "RevisionStatus" to DeliverableStatus.entries, "ApprovalStatus" to ApprovalStatus.entries,
            "ApprovalStepStatus" to ApprovalStepStatus.entries, "PinPolicy" to PinPolicy.entries,
        ).forEach { (name, entries) ->
            assertThat(schemas.getValue(name)["enum"]).describedAs(name).isEqualTo(entries.map { it.name })
        }
    }

    @Test
    fun `W1이 구현한 응답 DTO의 필드가 스키마와 같다`() {
        assertSameFields("User", UserView::class)
        assertSameFields("Approval", ApprovalResponse::class)
        assertSameFields("ApprovalStep", ApprovalStepView::class)
        assertSameFields("Audit", AuditView::class)
        assertSameFields("Link", ModuleLinkView::class)
        assertSameFields("GateBaseline", GateBaselineResponse::class)
        assertSameFields("GateBaselineItem", GateBaselineItem::class)
        assertSameFields("Gate", GateResponse::class)
        assertSameFields("GatePatch", GatePatch::class)
        assertSameFields("GatePdmBaseline", GatePdmBaselineResponse::class)
        assertSameFields("GatePdmBaselineItem", GatePdmBaselineItem::class)
        assertSameFields("GatePdmTarget", GatePdmTargetView::class)
        assertSameFields("GatePdmTargetList", GatePdmTargetsResponse::class)
        assertSameFields("GatePdmTargetCreate", GatePdmTargetCreate::class)
        assertSameFields("AuditList", ProjectAuditResponse::class)
        val approval = mapper.writeValueAsString(schemas.getValue("Approval")["example"])
        assertThat(approval).contains("PENDING").contains("WAITING")
    }

    private fun assertSameFields(schema: String, type: KClass<*>) {
        val fields = type.primaryConstructor!!.parameters.map { it.name!! }
        assertThat((schemas.getValue(schema)["properties"] as Map<String, Any?>).keys).describedAs(schema).containsExactlyInAnyOrderElementsOf(fields)
        assertThat(schemas.getValue(schema)["required"] as List<String>).describedAs(schema).containsExactlyInAnyOrderElementsOf(fields)
    }

    private companion object {
        /** 데모 모드에서만 인증 없이 공개하는 조회. */
        val PUBLIC = setOf("get /demo/users")
    }

    private data class Operation(val method: String, val path: String, val body: Map<String, Any?>)

    private fun operations() = paths.flatMap { (path, item) ->
        item.filterKeys { it in setOf("get", "post", "put", "patch", "delete") }.map { (method, body) -> Operation(method, path, body as Map<String, Any?>) }
    }

    private fun walk(node: Any?, visit: (String, Any?) -> Unit) {
        when (node) {
            is Map<*, *> -> node.forEach { (key, value) -> visit(key.toString(), value); walk(value, visit) }
            is List<*> -> node.forEach { walk(it, visit) }
        }
    }
}
