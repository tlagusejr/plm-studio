package studio.plm.core.approval

import org.springframework.data.domain.Limit
import org.springframework.stereotype.Component
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.user.UserWorkGroup
import studio.plm.core.user.UserWorkItem
import studio.plm.core.user.UserWorkKind
import studio.plm.core.user.UserWorkSource

/** 이 사람이 결정하거나 회수해야 끝나는 결재. 아직 차례가 아닌 단계도 센다. */
@Component
class ApprovalUserWork(private val requests: ApprovalRequestRepository) : UserWorkSource {
    override fun find(userId: String): List<UserWorkGroup> = listOf(
        group(UserWorkKind.DECISION, requests.countUndecidedFor(userId)) { requests.findUndecidedFor(userId, it) },
        group(UserWorkKind.SUBMISSION, requests.countByRequesterIdAndStatus(userId, ApprovalStatus.PENDING)) {
            requests.findByRequesterIdAndStatusOrderBySubmittedAtAscIdAsc(userId, ApprovalStatus.PENDING, it)
        },
    )

    /** 범위는 결재 대상이 속한 실제 프로젝트나 PDM 범위다. */
    private fun group(kind: UserWorkKind, total: Long, samples: (Limit) -> List<ApprovalRequest>) = UserWorkGroup(
        kind,
        ModuleCodes.CORE,
        APPROVAL,
        total,
        if (total == 0L) {
            emptyList()
        } else {
            samples(UserWorkSource.SAMPLES).map {
                UserWorkItem(ExternalArtifactRef(ModuleCodes.CORE, APPROVAL, it.id), it.scopeRef, it.subjectTitle, null)
            }
        },
    )

    private companion object {
        const val APPROVAL = "APPROVAL"
    }
}
