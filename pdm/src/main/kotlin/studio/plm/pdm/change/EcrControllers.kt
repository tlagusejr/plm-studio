package studio.plm.pdm.change

import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcrCreate
import studio.plm.pdm.api.EcrEcoCreate
import studio.plm.pdm.api.EcrPut
import studio.plm.pdm.api.EcrSubmit

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/ecrs")
class EcrController(private val service: EcrService) {
    @GetMapping
    fun list(@PathVariable scopeId: String, actor: Actor) = service.list(scopeId, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@PathVariable scopeId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: EcrCreate) =
        service.create(scopeId, actor, expected.value, input)

    @GetMapping("/{ecrId}")
    fun detail(@PathVariable scopeId: String, @PathVariable ecrId: String, actor: Actor) = service.get(scopeId, ecrId, actor)

    @PutMapping("/{ecrId}")
    fun put(
        @PathVariable scopeId: String,
        @PathVariable ecrId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: EcrPut,
    ) = service.put(scopeId, ecrId, actor, expected.value, input)

    @PostMapping("/{ecrId}/submit")
    fun submit(
        @PathVariable scopeId: String,
        @PathVariable ecrId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: EcrSubmit,
    ) = service.submit(scopeId, ecrId, actor, expected.value, input)

    @PostMapping("/{ecrId}/eco")
    @ResponseStatus(HttpStatus.CREATED)
    fun createEco(
        @PathVariable scopeId: String,
        @PathVariable ecrId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: EcrEcoCreate,
    ) = service.createEco(scopeId, ecrId, actor, expected.value, input)
}
