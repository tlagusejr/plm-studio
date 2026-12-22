package studio.plm.pdm.vault

import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.user.UserService
import studio.plm.pdm.api.DocumentCreate
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmDemoContributor
import studio.plm.pdm.api.PdmDemoFixtures
import studio.plm.pdm.shared.PdmScopeRepository
import studio.plm.pdm.shared.PdmVaultProperties

/** B 문서 데모. 저장소가 꺼져 있거나 이미 문서가 있으면 아무것도 바꾸지 않는다. */
@Component
@Order(30)
class PdmVaultDemoContributor(
    private val scopes: PdmScopeRepository,
    private val access: PdmAccess,
    private val users: UserService,
    private val documents: PdmDocumentRepository,
    private val service: DocumentService,
    private val vault: PdmVaultProperties,
) : PdmDemoContributor {
    @Transactional
    override fun seed() {
        if (!vault.enabled) return
        val scope = scopes.findByCode(PdmDemoFixtures.SCOPE_MAIN) ?: return
        val owner = users.findActiveActor("engineer") ?: return
        if (documents.existsByScopeIdAndNumber(scope.id, DEMO_DOCUMENT)) return
        val version = access.requireRead(scope.id, owner).version
        service.create(scope.id, owner, version, DocumentCreate(DEMO_DOCUMENT, "구동 모듈 설계 사양서"))
    }

    private companion object {
        const val DEMO_DOCUMENT = "DOC-001"
    }
}
