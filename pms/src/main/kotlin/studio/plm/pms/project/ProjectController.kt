package studio.plm.pms.project

import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.*
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.user.Actor

@RestController
@RequestMapping("/api/v1")
class ProjectController(private val service: ProjectService) {
    @GetMapping("/dashboard")
    fun dashboard(actor: Actor) = service.dashboard(actor)

    @GetMapping("/projects")
    fun list(actor: Actor) = service.list(actor)

    @PostMapping("/projects")
    @ResponseStatus(HttpStatus.CREATED)
    fun create(actor: Actor, @RequestBody input: ProjectCreate) = service.create(actor, input)

    @GetMapping("/projects/{id}")
    fun detail(@PathVariable id: String, actor: Actor) = service.detail(id, actor)

    @PatchMapping("/projects/{id}")
    fun patch(@PathVariable id: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: ProjectPatch) =
        service.patch(id, actor, expected.value, input)

    @PostMapping("/projects/{id}/cancel")
    fun cancel(@PathVariable id: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: ProjectCancel) =
        service.cancel(id, actor, expected.value, input.reason)

    @PutMapping("/projects/{id}/owner")
    fun owner(@PathVariable id: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: ProjectOwnerPut) =
        service.changeOwner(id, actor, expected.value, input.ownerId)

    @GetMapping("/projects/{id}/members")
    fun members(@PathVariable id: String, actor: Actor) = service.members(id, actor)

    @PutMapping("/projects/{id}/members/{userId}")
    fun put(@PathVariable id: String, @PathVariable userId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: MemberPut) =
        service.member(id, userId, actor, expected.value, input.role)

    @DeleteMapping("/projects/{id}/members/{userId}")
    fun delete(@PathVariable id: String, @PathVariable userId: String, actor: Actor, expected: ExpectedVersion) =
        service.member(id, userId, actor, expected.value, null)

    @GetMapping("/projects/{id}/audit")
    fun audit(@PathVariable id: String, actor: Actor) = service.audit(id, actor)

    @GetMapping("/projects/{id}/links")
    fun links(@PathVariable id: String, actor: Actor) = service.links(id, actor)
}
