package studio.plm.pdm.bom

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pdm.api.PdmRefs

/** 발행이 끝나지 않은 소유 BOM. */
@Component
class BomUserWork(private val boms: PdmBomViewRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PDM, PdmRefs.BOM, boms.countUnreleasedOwned(userId)) {
            boms.findUnreleasedOwned(userId, it)
        },
    )
}
