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
import studio.plm.pdm.api.EcoCreate
import studio.plm.pdm.api.EcoPut
import studio.plm.pdm.api.EcoSubmit

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/ecos")
class EcoController(
    private val service: EcoService,
    private val impacts: EcoImpactService,
    private val evidence: EcoImpactEvidenceService,
) {
    @GetMapping
    fun list(@PathVariable scopeId: String, actor: Actor) = service.list(scopeId, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(
        @PathVariable scopeId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: EcoCreate,
    ) = service.create(scopeId, actor, expected.value, input)

    @GetMapping("/{ecoId}")
    fun detail(@PathVariable scopeId: String, @PathVariable ecoId: String, actor: Actor) =
        service.get(scopeId, ecoId, actor)

    @GetMapping("/{ecoId}/impact")
    fun impact(@PathVariable scopeId: String, @PathVariable ecoId: String, actor: Actor) =
        impacts.get(scopeId, ecoId, actor)

    @GetMapping("/{ecoId}/approvals/{approvalId}/impact")
    fun impactEvidence(@PathVariable scopeId: String, @PathVariable ecoId: String, @PathVariable approvalId: String, actor: Actor) =
        evidence.get(scopeId, ecoId, approvalId, actor)

    @PutMapping("/{ecoId}")
    fun put(
        @PathVariable scopeId: String,
        @PathVariable ecoId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: EcoPut,
    ) = service.put(scopeId, ecoId, actor, expected.value, input)

    @PostMapping("/{ecoId}/submit")
    fun submit(
        @PathVariable scopeId: String,
        @PathVariable ecoId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: EcoSubmit,
    ) = service.submit(scopeId, ecoId, actor, expected.value, input)
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/ecns")
class EcnController(private val service: EcoService) {
    @GetMapping
    fun list(@PathVariable scopeId: String, actor: Actor) = service.listEcns(scopeId, actor)

    @GetMapping("/{ecnId}")
    fun detail(@PathVariable scopeId: String, @PathVariable ecnId: String, actor: Actor) =
        service.getEcn(scopeId, ecnId, actor)
}
