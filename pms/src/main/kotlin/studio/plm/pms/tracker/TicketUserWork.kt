package studio.plm.pms.tracker

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pms.api.PmsRefs

/** 진행 중 프로젝트의 미해결 소유 티켓. */
@Component
class TicketUserWork(private val tickets: TicketRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PMS, PmsRefs.TICKET, tickets.countOwned(userId, TicketStatus.UNRESOLVED)) {
            tickets.findOwned(userId, TicketStatus.UNRESOLVED, it)
        },
    )
}
