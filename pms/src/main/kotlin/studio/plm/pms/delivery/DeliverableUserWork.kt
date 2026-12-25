package studio.plm.pms.delivery

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pms.api.PmsRefs

/** 진행 중 프로젝트에서 게이트를 통과하지 않은 소유 산출물. */
@Component
class DeliverableUserWork(private val deliverables: DeliverableRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PMS, PmsRefs.DELIVERABLE, deliverables.countOpenOwned(userId)) {
            deliverables.findOpenOwned(userId, it)
        },
    )
}
