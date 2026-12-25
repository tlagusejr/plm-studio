package studio.plm.pms.project

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectStatus

/** 혼자 관리하거나 소유한 진행 중 프로젝트. */
@Component
class ProjectUserWork(private val projects: ProjectRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.SOLE_MANAGER, ModuleCodes.PMS, PmsRefs.PROJECT, projects.countSolelyManaged(userId)) {
            projects.findSolelyManaged(userId, it)
        },
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PMS, PmsRefs.PROJECT, projects.countByOwnerIdAndStatus(userId, ProjectStatus.ACTIVE)) {
            projects.findOwned(userId, ProjectStatus.ACTIVE, it)
        },
    )
}
