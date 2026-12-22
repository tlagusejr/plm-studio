package studio.plm.pms.api

import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.ApprovalStepView
import studio.plm.core.approval.ApprovalView
import studio.plm.core.common.ExternalArtifactRef
import java.time.Instant

/** 프로젝트에 속하지 않는 목록 응답: `{items:[...]}`. */
data class ItemsResponse<T>(val items: List<T>)

/** 프로젝트 내부 목록 응답: `{projectVersion, items:[...]}`. */
data class ProjectItemsResponse<T>(val projectVersion: Long, val items: List<T>)

/** 기존 프로젝트에 대한 모든 쓰기의 성공 응답. */
data class ProjectWriteResponse<T>(val projectId: String, val projectVersion: Long, val result: T)

/** 삭제의 result. */
data class DeletedResult(val id: String)

/**
 * 결재 요청의 HTTP 표현. 결재함과 게이트·산출물 submit의 result가 같은 모양을 쓴다.
 *
 * 1차의 모든 결재는 PMS 소속이므로 projectId는 scope ID와 같다.
 */
data class ApprovalResponse(
    val id: String,
    val projectId: String,
    val projectVersion: Long,
    val subjectRef: ExternalArtifactRef,
    val subjectTitle: String,
    val requesterId: String,
    val status: ApprovalStatus,
    val currentSeq: Int,
    val submittedAt: Instant,
    val steps: List<ApprovalStepView>,
) {
    companion object {
        fun of(approval: ApprovalView, projectVersion: Long) = ApprovalResponse(
            id = approval.id,
            projectId = approval.scopeRef.id,
            projectVersion = projectVersion,
            subjectRef = approval.subjectRef,
            subjectTitle = approval.subjectTitle,
            requesterId = approval.requesterId,
            status = approval.status,
            currentSeq = approval.currentSeq,
            submittedAt = approval.submittedAt,
            steps = approval.steps,
        )
    }
}
