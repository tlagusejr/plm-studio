package studio.plm.pms.api

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Component
import studio.plm.core.approval.ApprovalScopeAccess
import studio.plm.core.approval.ApprovalScopeReader
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.Actor

/** 공통 결재함에 PMS 프로젝트의 접근 권한과 projectVersion을 제공한다. [ProjectAccess]가 없으면 비활성이다. */
@Component
class PmsApprovalScopeReader(private val projects: ObjectProvider<ProjectAccess>) : ApprovalScopeReader {
    override fun supports(scopeModule: String): Boolean = scopeModule == ModuleCodes.PMS && projects.ifAvailable != null

    override fun readable(scopeIds: Set<String>, actor: Actor): Map<String, ApprovalScopeAccess> =
        projects.getObject().findReadable(scopeIds, actor).mapValues { (id, project) ->
            ApprovalScopeAccess(id, project.version, manager = actor.isAdmin || project.role == ProjectRole.PM)
        }
}
