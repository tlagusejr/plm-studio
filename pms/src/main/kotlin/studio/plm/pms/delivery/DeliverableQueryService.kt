package studio.plm.pms.delivery

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectItemsResponse

/** 산출물 목록·개정 이력 읽기. 프로젝트 접근 권한을 먼저 확인한다. */
@Service
class DeliverableQueryService(
    private val projects: ProjectAccess,
    private val deliverables: DeliverableRepository,
    private val revisions: RevisionService,
) {

    @Transactional(readOnly = true)
    fun list(projectId: String, actor: Actor): ProjectItemsResponse<DeliverableResponse> {
        val scope = projects.requireRead(projectId, actor)
        val found = deliverables.findAllByProjectIdOrderByCreatedAtAscIdAsc(projectId)
        val byId = revisions.findAll(found.mapNotNull { it.currentRevisionId })
        return ProjectItemsResponse(
            scope.version,
            found.map { deliverable ->
                val revision = deliverable.currentRevisionId?.let(byId::get)?.toResponse()
                deliverable.toResponse(revision)
            },
        )
    }

    @Transactional(readOnly = true)
    fun revisions(projectId: String, deliverableId: String, actor: Actor): ProjectItemsResponse<RevisionResponse> {
        val scope = projects.requireRead(projectId, actor)
        val deliverable = deliverableId.takeIf(EntityIds::isCanonical)?.let { deliverables.findByIdAndProjectId(it, projectId) }
            ?: throw PlmException.notFound("산출물을 찾을 수 없습니다.")
        val history = revisions.history(PmsRefs.deliverable(deliverable.id))
        return ProjectItemsResponse(scope.version, history.map { it.toResponse() })
    }
}
