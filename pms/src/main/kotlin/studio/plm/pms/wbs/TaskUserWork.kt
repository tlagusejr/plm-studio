package studio.plm.pms.wbs

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pms.api.PmsRefs

/** 진행 중 프로젝트의 끝나지 않은 담당 작업. */
@Component
class TaskUserWork(private val tasks: TaskRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.ASSIGNMENT, ModuleCodes.PMS, PmsRefs.TASK, tasks.countUnfinished(userId, Task.COMPLETE_PROGRESS)) {
            tasks.findUnfinished(userId, Task.COMPLETE_PROGRESS, it)
        },
    )
}
