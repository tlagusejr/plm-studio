package studio.plm.it.quality

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import java.nio.charset.StandardCharsets
import java.util.UUID

/** W3 품질 통합 테스트가 실제 HTTP 계약만으로 프로젝트·산출물·티켓·결재를 다루게 돕는다. */
class QualityApi(private val mvc: MockMvc) {
    private val mapper: ObjectMapper = jacksonObjectMapper()

    data class ProjectFixture(val id: String, val version: Long, val gates: Map<String, String>)

    data class Write(val version: Long, val result: JsonNode) {
        val id: String get() = result["id"].asText()
    }

    inner class ApiResponse(val status: Int, val body: String) {
        val json: JsonNode by lazy { mapper.readTree(body) }

        fun expect(expected: Int): ApiResponse {
            if (status != expected) {
                throw AssertionError("expected HTTP $expected but was $status: $body")
            }
            return this
        }

        fun write(expected: Int): Write {
            expect(expected)
            val node = json
            return Write(node["projectVersion"].asLong(), node["result"])
        }

        val items: List<JsonNode> get() = json["items"].toList()
    }

    fun demoUsers(): Map<String, String> {
        val response = get("/api/v1/demo/users").expect(200)
        return response.items.associate { it["login"].asText() to it["id"].asText() }
    }

    /** 테스트마다 고유 코드의 프로젝트를 만들고 네 게이트 ID를 돌려준다. */
    fun createProject(
        users: Map<String, String>,
        code: String = "QA-${UUID.randomUUID().toString().take(8).uppercase()}",
    ): ProjectFixture {
        val body = mapOf(
            "code" to code,
            "name" to "품질 검증 프로젝트",
            "startDate" to "2026-12-01",
            "endDate" to "2027-06-30",
            "members" to listOf(
                mapOf("userId" to users.getValue("engineer"), "role" to "MEMBER"),
                mapOf("userId" to users.getValue("qa"), "role" to "APPROVER"),
                mapOf("userId" to users.getValue("director"), "role" to "APPROVER"),
                mapOf("userId" to users.getValue("viewer"), "role" to "VIEWER"),
            ),
        )
        val created = post("/api/v1/projects", "pm", body).expect(201).json
        val id = created["id"].asText()
        val gates = get("/api/v1/projects/$id/gates", "pm").expect(200).items
            .associate { it["stage"].asText() to it["id"].asText() }
        return ProjectFixture(id, created["projectVersion"].asLong(), gates)
    }

    fun get(path: String, login: String? = null): ApiResponse {
        val builder = MockMvcRequestBuilders.get(path)
        login?.let { builder.header("X-Demo-User", it) }
        return perform(builder)
    }

    fun post(path: String, login: String, body: Any? = null, ifMatch: Long? = null): ApiResponse {
        val builder = MockMvcRequestBuilders.post(path).header("X-Demo-User", login)
        if (body != null) {
            builder.contentType(MediaType.APPLICATION_JSON)
            builder.content(mapper.writeValueAsString(body))
        }
        if (ifMatch != null) builder.header(HttpHeaders.IF_MATCH, "\"$ifMatch\"")
        return perform(builder)
    }

    fun patch(path: String, login: String, body: Any, ifMatch: Long): ApiResponse {
        val builder = MockMvcRequestBuilders.patch(path)
            .header("X-Demo-User", login)
            .header(HttpHeaders.IF_MATCH, "\"$ifMatch\"")
            .contentType(MediaType.APPLICATION_JSON)
            .content(mapper.writeValueAsString(body))
        return perform(builder)
    }

    fun delete(path: String, login: String, ifMatch: Long? = null): ApiResponse {
        val builder = MockMvcRequestBuilders.delete(path).header("X-Demo-User", login)
        if (ifMatch != null) builder.header(HttpHeaders.IF_MATCH, "\"$ifMatch\"")
        return perform(builder)
    }

    fun deliverables(projectId: String, login: String = "pm"): ApiResponse =
        get("/api/v1/projects/$projectId/deliverables", login).expect(200)

    fun revisions(projectId: String, deliverableId: String, login: String = "pm"): ApiResponse =
        get("/api/v1/projects/$projectId/deliverables/$deliverableId/revisions", login).expect(200)

    fun tickets(projectId: String, query: String = "", login: String = "pm"): ApiResponse =
        get("/api/v1/projects/$projectId/tickets${if (query.isEmpty()) "" else "?$query"}", login).expect(200)

    fun createDeliverable(
        projectId: String,
        version: Long,
        gateId: String,
        title: String,
        ownerId: String,
        required: Boolean = true,
        login: String = "pm",
    ): Write = post(
        "/api/v1/projects/$projectId/deliverables",
        login,
        mapOf("gateId" to gateId, "title" to title, "ownerId" to ownerId, "required" to required),
        version,
    ).write(201)

    fun createRevision(
        projectId: String,
        deliverableId: String,
        version: Long,
        fileName: String,
        sha256: String,
        login: String = "engineer",
        note: String? = null,
        sizeBytes: Long = 1024L,
        mimeType: String? = null,
        storageKey: String? = null,
    ): Write {
        val body = mutableMapOf<String, Any?>(
            "fileName" to fileName,
            "sizeBytes" to sizeBytes,
            "sha256" to sha256,
        )
        if (note != null) body["note"] = note
        if (mimeType != null) body["mimeType"] = mimeType
        if (storageKey != null) body["storageKey"] = storageKey
        return post("/api/v1/projects/$projectId/deliverables/$deliverableId/revisions", login, body, version).write(201)
    }

    fun submitRevision(
        projectId: String,
        deliverableId: String,
        revisionId: String,
        version: Long,
        approverIds: List<String>,
        login: String = "engineer",
    ): ApiResponse = post(
        "/api/v1/projects/$projectId/deliverables/$deliverableId/revisions/$revisionId/submit",
        login,
        mapOf("approverIds" to approverIds),
        version,
    )

    fun createTicket(
        projectId: String,
        version: Long,
        body: Map<String, Any?>,
        login: String,
    ): ApiResponse = post("/api/v1/projects/$projectId/tickets", login, body, version)

    fun updateTicket(
        projectId: String,
        ticketId: String,
        version: Long,
        body: Map<String, Any?>,
        login: String,
    ): ApiResponse = patch("/api/v1/projects/$projectId/tickets/$ticketId", login, body, version)

    fun approve(approvalId: String, version: Long, login: String, comment: String? = null): ApiResponse =
        post(
            "/api/v1/approvals/$approvalId/approve",
            login,
            comment?.let { mapOf("comment" to it) },
            version,
        )

    fun reject(approvalId: String, version: Long, login: String, comment: String?): ApiResponse =
        post(
            "/api/v1/approvals/$approvalId/reject",
            login,
            if (comment == null) emptyMap<String, Any?>() else mapOf("comment" to comment),
            version,
        )

    fun withdraw(approvalId: String, version: Long, login: String): ApiResponse =
        post("/api/v1/approvals/$approvalId/withdraw", login, null, version)

    fun submitGate(projectId: String, gateId: String, version: Long, approverIds: List<String>, login: String = "pm"): ApiResponse =
        post("/api/v1/projects/$projectId/gates/$gateId/submit", login, mapOf("approverIds" to approverIds), version)

    private fun perform(builder: MockHttpServletRequestBuilder): ApiResponse {
        val response = mvc.perform(builder).andReturn().response
        return ApiResponse(response.status, response.getContentAsString(StandardCharsets.UTF_8))
    }

    companion object {
        val SHA_A: String = "a".repeat(64)
        val SHA_B: String = "b".repeat(64)
        val SHA_C: String = "c".repeat(64)

        fun JsonNode.fieldNamesSet(): Set<String> = fieldNames().asSequence().toSet()

        fun JsonNode.isNullField(name: String): Boolean = has(name) && get(name).isNull
    }
}
