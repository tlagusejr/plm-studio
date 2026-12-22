package studio.plm.pdm.change

import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.user.UserService
import studio.plm.pdm.api.EcoCreate
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmDemoContributor
import studio.plm.pdm.api.PdmDemoFixtures
import studio.plm.pdm.shared.PdmScopeRepository

/** B ECO 데모. 이미 ECO가 있으면 아무것도 바꾸지 않는다. */
@Component
@Order(30)
class PdmChangeDemoContributor(
    private val scopes: PdmScopeRepository,
    private val access: PdmAccess,
    private val users: UserService,
    private val ecos: PdmEcoRepository,
    private val service: EcoService,
) : PdmDemoContributor {
    @Transactional
    override fun seed() {
        val scope = scopes.findByCode(PdmDemoFixtures.SCOPE_MAIN) ?: return
        val owner = users.findActiveActor("engineer") ?: return
        if (ecos.existsByScopeIdAndNumber(scope.id, DEMO_ECO)) return
        val version = access.requireRead(scope.id, owner).version
        service.create(scope.id, owner, version, EcoCreate(DEMO_ECO, "구동 모듈 설계 변경", "설계 검토 결과 반영"))
    }

    private companion object {
        const val DEMO_ECO = "ECO-001"
    }
}
