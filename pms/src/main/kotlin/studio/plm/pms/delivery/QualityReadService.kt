package studio.plm.pms.delivery

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.pms.api.BlockerItem
import studio.plm.pms.api.DeliverableStatus
import studio.plm.pms.api.EvidenceItem
import studio.plm.pms.api.PendingDeliverable
import studio.plm.pms.api.QualityRead
import studio.plm.pms.tracker.Ticket
import studio.plm.pms.tracker.TicketRepository
import studio.plm.pms.tracker.TicketStatus

/**
 * 게이트·대시보드·멤버 검증용 품질 읽기 포트(W3 구현).
 *
 * W3 저장소와 plm-core의 리비전 읽기만 의존한다. W2 서비스는 전혀 주입하지 않으므로 순환 의존이 없다.
 */
@Service
class QualityReadService(
    private val deliverables: DeliverableRepository,
    private val tickets: TicketRepository,
    private val revisions: RevisionService,
) : QualityRead {

    @Transactional(readOnly = true)
    override fun evidence(projectId: String, gateId: String): List<EvidenceItem> {
        val required = deliverables.findAllByProjectIdAndGateIdAndRequiredTrueOrderByCreatedAtAscIdAsc(projectId, gateId)
        if (required.isEmpty()) return emptyList()
        val revisionById = revisions.findAll(required.mapNotNull { it.currentRevisionId })
        return required.map { deliverable ->
            val revision = deliverable.currentRevisionId?.let(revisionById::get)
            EvidenceItem(
                deliverableId = deliverable.id,
                title = deliverable.title,
                revisionId = deliverable.currentRevisionId,
                status = revision?.let { DeliverableStatus.from(it.lifecycleState) },
            )
        }
    }

    @Transactional(readOnly = true)
    override fun deliverableTitles(projectId: String, deliverableIds: Set<String>): Map<String, String> =
        deliverables.findAllById(deliverableIds).filter { it.projectId == projectId }.associate { it.id to it.title }

    @Transactional(readOnly = true)
    override fun pendingDeliverables(projectId: String, gateId: String): List<PendingDeliverable> {
        val found = deliverables.findAllByProjectIdAndGateIdOrderByCreatedAtAscIdAsc(projectId, gateId)
        if (found.isEmpty()) return emptyList()
        val revisionById = revisions.findAll(found.mapNotNull { it.currentRevisionId })
        return found.mapNotNull { deliverable ->
            val approvalId = deliverable.activeRequestId ?: return@mapNotNull null
            val revision = deliverable.currentRevisionId?.let(revisionById::get) ?: return@mapNotNull null
            if (revision.lifecycleState == LifecycleState.IN_REVIEW) {
                PendingDeliverable(deliverable.id, deliverable.title, approvalId)
            } else {
                null
            }
        }
    }

    @Transactional(readOnly = true)
    override fun blockers(projectId: String, gateId: String): List<BlockerItem> =
        tickets.findAllByProjectIdAndBlockingTrueAndStatusInOrderByCreatedAtAscIdAsc(projectId, TicketStatus.UNRESOLVED)
            .filter { it.gateId == null || it.gateId == gateId }
            .map { BlockerItem(it.id, it.title, it.gateId) }

    @Transactional(readOnly = true)
    override fun blockingCount(projectIds: Set<String>): Map<String, Int> {
        if (projectIds.isEmpty()) return emptyMap()
        return tickets.findAllByProjectIdInAndBlockingTrueAndStatusIn(projectIds, TicketStatus.UNRESOLVED)
            .groupingBy(Ticket::projectId)
            .eachCount()
    }

    @Transactional(readOnly = true)
    override fun hasAssignments(projectId: String, userId: String): Boolean =
        deliverables.existsByProjectIdAndOwnerId(projectId, userId) ||
            tickets.existsByProjectIdAndOwnerIdAndStatusIn(projectId, userId, TicketStatus.UNRESOLVED)
}
