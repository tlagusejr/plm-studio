package studio.plm.pdm.shared

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource
import studio.plm.core.user.userWorkGroup
import studio.plm.pdm.api.PdmRefs

/**
 * JPQL 조건: 개정 r이 소유 객체의 최신 개정이고 아직 작성 중이거나 결재 중이다. 남은 일로 셀 품목·BOM·문서를 고를 때 쓴다.
 */
internal const val LATEST_IS_OPEN = """
          r.lifecycleState in (studio.plm.core.revision.LifecycleState.IN_WORK, studio.plm.core.revision.LifecycleState.IN_REVIEW)
          and not exists (
            select 1 from CoreRevision x
            where x.ownerModule = r.ownerModule and x.ownerType = r.ownerType and x.ownerId = r.ownerId and x.sequenceNo > r.sequenceNo
          )"""

/** 혼자 관리하거나 소유한 PDM 범위. */
@Component
class PdmScopeUserWork(private val scopes: PdmScopeRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        userWorkGroup(UserWorkKind.SOLE_MANAGER, ModuleCodes.PDM, PdmRefs.SCOPE, scopes.countSolelyManaged(userId)) {
            scopes.findSolelyManaged(userId, it)
        },
        userWorkGroup(UserWorkKind.OWNERSHIP, ModuleCodes.PDM, PdmRefs.SCOPE, scopes.countByOwnerId(userId)) {
            scopes.findOwned(userId, it)
        },
    )
}
