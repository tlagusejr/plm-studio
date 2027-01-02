package studio.plm.pdm.change

import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcnSourceHistory
import studio.plm.pdm.api.EcnSourceReader
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.IssuedBomTarget
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmRefs

@RestController
class EcnSourceHistoryController(
    private val access: PdmAccess,
    private val ecns: PdmEcnRepository,
    private val ecos: PdmEcoRepository,
    private val items: PdmEcoItemRepository,
    private val reader: EcnSourceReader,
) {
    @GetMapping("/api/v1/pdm/scopes/{scopeId}/ecns/{ecnId}/source-history")
    @Transactional(readOnly = true)
    fun history(@PathVariable scopeId: String, @PathVariable ecnId: String, actor: Actor): PdmItemsResponse<EcnSourceHistory> {
        val scope = access.requireRead(scopeId, actor)
        val ecn = EntityIds.findCanonical(ecnId) { ecns.findByIdAndScopeId(it, scopeId) }
            ?: throw PlmException.notFound("ECN을 찾을 수 없습니다.")
        val eco = EntityIds.findCanonical(ecn.ecoId) { ecos.findByIdAndScopeId(it, scopeId) }
            ?.takeIf { it.status == EcoStatus.RELEASED } ?: throw PlmException.notFound("ECN을 찾을 수 없습니다.")
        val targets = items.findAllByEcoIdOrderBySortNoAscIdAsc(eco.id)
            .filter { it.entityType == PdmRefs.BOM }
            .map { IssuedBomTarget(it.entityId, it.fromRevisionId, it.toRevisionId, it.releasedNumber, it.releasedName) }
        return PdmItemsResponse(scope.version, reader.history(scopeId, targets))
    }
}
