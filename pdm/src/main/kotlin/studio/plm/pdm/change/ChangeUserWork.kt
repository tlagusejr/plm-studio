package studio.plm.pdm.change

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.EcrStatus
import studio.plm.pdm.api.PdmRefs

/** 발행이나 승인이 끝나지 않은 소유 ECO와 ECR. */
@Component
class ChangeUserWork(private val ecos: PdmEcoRepository, private val ecrs: PdmEcrRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PDM, PdmRefs.ECO, ecos.countByOwnerIdAndStatusIn(userId, ECO_OPEN)) {
            ecos.findOwned(userId, ECO_OPEN, it)
        },
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PDM, PdmRefs.ECR, ecrs.countByOwnerIdAndStatusIn(userId, ECR_OPEN)) {
            ecrs.findOwned(userId, ECR_OPEN, it)
        },
    )

    private companion object {
        val ECO_OPEN = listOf(EcoStatus.DRAFT, EcoStatus.IN_REVIEW)
        val ECR_OPEN = listOf(EcrStatus.DRAFT, EcrStatus.IN_REVIEW)
    }
}
