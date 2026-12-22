package studio.plm.pms.tracker

import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PatchMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.user.Actor
import studio.plm.pms.api.ProjectItemsResponse
import studio.plm.pms.api.ProjectWriteResponse

/** docs/openapi.yaml의 /projects/{projectId}/tickets 경로. */
@RestController
@RequestMapping("/api/v1/projects/{projectId}/tickets")
class TicketController(
    private val queries: TicketQueryService,
    private val writes: TicketWriteService,
) {

    @GetMapping
    fun list(
        @PathVariable projectId: String,
        @RequestParam(required = false) kind: TicketKind?,
        @RequestParam(required = false) status: TicketStatus?,
        @RequestParam(required = false) gateId: String?,
        @RequestParam(required = false) blocking: Boolean?,
        actor: Actor,
    ): ProjectItemsResponse<TicketResponse> = queries.list(projectId, kind, status, gateId, blocking, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(
        @PathVariable projectId: String,
        expected: ExpectedVersion,
        @RequestBody body: TicketCreateRequest,
        actor: Actor,
    ): ProjectWriteResponse<TicketResponse> = writes.create(projectId, expected.value, body, actor)

    @PatchMapping("/{ticketId}")
    fun update(
        @PathVariable projectId: String,
        @PathVariable ticketId: String,
        expected: ExpectedVersion,
        @RequestBody body: com.fasterxml.jackson.databind.JsonNode,
        actor: Actor,
    ): ProjectWriteResponse<TicketResponse> = writes.update(projectId, ticketId, expected.value, TicketPatch.parse(body), actor)
}
