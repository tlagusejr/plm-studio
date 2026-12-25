package studio.plm.pdm.vault

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pdm.api.PdmRefs

/** 본인만 풀 수 있는 체크아웃과 발행이 끝나지 않은 소유 문서. */
@Component
class DocumentUserWork(private val documents: PdmDocumentRepository, private val checkouts: PdmDocumentCheckoutRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.CHECKOUT, ModuleCodes.PDM, PdmRefs.DOCUMENT, checkouts.countByUserId(userId)) {
            checkouts.findCheckedOut(userId, it)
        },
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PDM, PdmRefs.DOCUMENT, documents.countUnreleasedOwned(userId)) {
            documents.findUnreleasedOwned(userId, it)
        },
    )
}
