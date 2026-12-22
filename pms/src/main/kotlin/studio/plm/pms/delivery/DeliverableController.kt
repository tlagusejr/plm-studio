package studio.plm.pms.delivery

import com.fasterxml.jackson.databind.JsonNode
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PatchMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.user.Actor
import studio.plm.pms.api.ApprovalResponse
import studio.plm.pms.api.ProjectItemsResponse
import studio.plm.pms.api.ProjectWriteResponse

/** docs/openapi.yaml의 /projects/{projectId}/deliverables 경로. */
@RestController
@RequestMapping("/api/v1/projects/{projectId}/deliverables")
class DeliverableController(
    private val queries: DeliverableQueryService,
    private val writes: DeliverableWriteService,
) {

    @GetMapping
    fun list(@PathVariable projectId: String, actor: Actor): ProjectItemsResponse<DeliverableResponse> =
        queries.list(projectId, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(
        @PathVariable projectId: String,
        expected: ExpectedVersion,
        @RequestBody body: DeliverableCreateRequest,
        actor: Actor,
    ): ProjectWriteResponse<DeliverableResponse> = writes.create(projectId, expected.value, body, actor)

    @PatchMapping("/{deliverableId}")
    fun update(
        @PathVariable projectId: String,
        @PathVariable deliverableId: String,
        expected: ExpectedVersion,
        @RequestBody body: JsonNode,
        actor: Actor,
    ): ProjectWriteResponse<DeliverableResponse> =
        writes.update(projectId, deliverableId, expected.value, DeliverablePatch.parse(body), actor)

    @GetMapping("/{deliverableId}/revisions")
    fun revisions(
        @PathVariable projectId: String,
        @PathVariable deliverableId: String,
        actor: Actor,
    ): ProjectItemsResponse<RevisionResponse> = queries.revisions(projectId, deliverableId, actor)

    @PostMapping("/{deliverableId}/revisions")
    @ResponseStatus(HttpStatus.CREATED)
    fun createRevision(
        @PathVariable projectId: String,
        @PathVariable deliverableId: String,
        expected: ExpectedVersion,
        @RequestBody body: RevisionCreateRequest,
        actor: Actor,
    ): ProjectWriteResponse<RevisionResponse> =
        writes.createRevision(projectId, deliverableId, expected.value, body, actor)

    @PostMapping("/{deliverableId}/revisions/{revisionId}/submit")
    fun submitRevision(
        @PathVariable projectId: String,
        @PathVariable deliverableId: String,
        @PathVariable revisionId: String,
        expected: ExpectedVersion,
        @RequestBody body: SubmitRequest,
        actor: Actor,
    ): ProjectWriteResponse<ApprovalResponse> =
        writes.submitRevision(projectId, deliverableId, revisionId, expected.value, body, actor)
}
