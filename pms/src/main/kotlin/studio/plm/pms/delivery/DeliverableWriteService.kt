package studio.plm.pms.delivery

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.SubmitApprovalCommand
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.FileMetaInput
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.user.Actor
import studio.plm.pms.api.ApprovalResponse
import studio.plm.pms.api.GateAccess
import studio.plm.pms.api.GateStatus
import studio.plm.pms.api.GateView
import studio.plm.pms.api.LockedProjectScope
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.ProjectWriteResponse
import studio.plm.pms.api.emptyPatch
import studio.plm.pms.api.findMember
import studio.plm.pms.api.requireTitle
import studio.plm.pms.api.requireWritable

/**
 * 산출물 슬롯·개정·상신 쓰기. 각 메서드는 별도 프록시의 @Transactional 경계이며, 첫 업무 호출은
 * [ProjectAccess.lockForWriteAuthorized]다. 확인 순서는 프로젝트 존재(404) → 멤버(403) →
 * authorize의 하위 소속(404)·행위 권한(403) → 버전(409 STALE_VERSION) → 종료 상태·전이(409)다.
 * 리비전과 파일 메타는 [RevisionService]로만 만들고 전이한다.
 */
@Service
class DeliverableWriteService(
    private val projects: ProjectAccess,
    private val gates: GateAccess,
    private val deliverables: DeliverableRepository,
    private val revisions: RevisionService,
    private val engine: ApprovalEngine,
    private val audit: AuditLogService,
    private val notifications: NotificationOutbox,
) {

    @Transactional
    fun create(
        projectId: String,
        expectedVersion: Long,
        request: DeliverableCreateRequest,
        actor: Actor,
    ): ProjectWriteResponse<DeliverableResponse> {
        var checkedGate: GateView? = null
        val scope = projects.lockForWriteAuthorized(projectId, actor, expectedVersion) { locked ->
            // ① 하위 소속 (404)
            checkedGate = gates.requireGate(projectId, request.gateId)
            // ② 행위 권한 (403)
            requirePm(locked)
        }
        scope.requireWritable()
        val gate = checkNotNull(checkedGate)
        requireOpen(gate, "OPEN 상태의 게이트에만 산출물을 등록할 수 있습니다.")
        val title = requireTitle(request.title, TITLE_SUBJECT)
        requireEligibleOwner(projectId, request.ownerId)

        val deliverable = deliverables.saveAndFlush(
            Deliverable(
                projectId = projectId,
                gateId = gate.id,
                title = title,
                ownerId = request.ownerId,
                required = request.required,
            ),
        )
        notifications.assigned(actor, null, deliverable.ownerId, PmsRefs.deliverable(deliverable.id), PmsRefs.scope(projectId), expectedVersion)
        val version = finish(deliverable, "DELIVERABLE_CREATED", null, describe(deliverable), actor)
        return ProjectWriteResponse(projectId, version, deliverable.toResponse(null))
    }

    @Transactional
    fun update(
        projectId: String,
        deliverableId: String,
        expectedVersion: Long,
        patch: DeliverablePatch,
        actor: Actor,
    ): ProjectWriteResponse<DeliverableResponse> {
        var found: Deliverable? = null
        val scope = projects.lockForWriteAuthorized(projectId, actor, expectedVersion) { locked ->
            // ① 하위 소속 (404)
            val deliverable = deliverables.requireInProject(projectId, deliverableId)
            found = deliverable
            // ② 행위 권한 (403)
            requirePm(locked)
        }
        scope.requireWritable()
        val deliverable = checkNotNull(found)
        if (!patch.hasAny) throw emptyPatch()
        requireOpen(gates.requireGate(projectId, deliverable.gateId), "OPEN 상태의 게이트에서만 산출물을 변경할 수 있습니다.")
        requireNotPending(deliverable)

        val newTitle = if (patch.titleSet) requireTitle(patch.title!!, TITLE_SUBJECT) else deliverable.title
        val newOwner = if (patch.ownerIdSet) {
            requireEligibleOwner(projectId, patch.ownerId!!)
            patch.ownerId!!
        } else {
            deliverable.ownerId
        }
        val newRequired = if (patch.requiredSet) patch.required!! else deliverable.required

        val before = describe(deliverable)
        val previousOwner = deliverable.ownerId
        deliverable.title = newTitle
        deliverable.ownerId = newOwner
        deliverable.required = newRequired
        deliverables.flush()
        notifications.assigned(actor, previousOwner, newOwner, PmsRefs.deliverable(deliverable.id), PmsRefs.scope(projectId), expectedVersion)
        val version = finish(deliverable, "DELIVERABLE_UPDATED", before, describe(deliverable), actor)
        val current = deliverable.currentRevisionId?.let { revisions.find(it)?.toResponse() }
        return ProjectWriteResponse(projectId, version, deliverable.toResponse(current))
    }

    @Transactional
    fun createRevision(
        projectId: String,
        deliverableId: String,
        expectedVersion: Long,
        request: RevisionCreateRequest,
        actor: Actor,
    ): ProjectWriteResponse<RevisionResponse> {
        var found: Deliverable? = null
        val scope = projects.lockForWriteAuthorized(projectId, actor, expectedVersion) { locked ->
            // ① 하위 소속 (404)
            val deliverable = deliverables.requireInProject(projectId, deliverableId)
            found = deliverable
            // ② 행위 권한 (403)
            requireRevisionAuthor(locked, deliverable, actor)
        }
        scope.requireWritable()
        val deliverable = checkNotNull(found)
        requireOpen(gates.requireGate(projectId, deliverable.gateId), "OPEN 상태의 게이트에서만 새 개정을 만들 수 있습니다.")
        requireNotPending(deliverable)
        val latest = revisions.findLatest(PmsRefs.deliverable(deliverable.id))
        if (latest != null && latest.lifecycleState !in NEW_REVISION_FROM) {
            throw PlmException.invalidTransition("결재 중이거나 통과한 개정에서는 새 개정을 만들 수 없습니다.")
        }

        val revision = revisions.create(
            CreateRevisionCommand(
                owner = PmsRefs.deliverable(deliverable.id),
                scope = PmsRefs.scope(projectId),
                note = request.note,
                file = FileMetaInput(
                    fileName = request.fileName,
                    sizeBytes = request.sizeBytes,
                    sha256 = request.sha256,
                    mimeType = request.mimeType,
                    storageKey = request.storageKey,
                ),
                actor = actor,
                change = RevisionChange.NEW_REVISION,
            ),
        )
        val before = deliverable.currentRevisionId
        deliverable.currentRevisionId = revision.id
        deliverables.flush()
        val version = finish(deliverable, "DELIVERABLE_REVISION_ADVANCED", before, revision.id, actor)
        return ProjectWriteResponse(projectId, version, revision.toResponse())
    }

    @Transactional
    fun submitRevision(
        projectId: String,
        deliverableId: String,
        revisionId: String,
        expectedVersion: Long,
        request: SubmitRequest,
        actor: Actor,
    ): ProjectWriteResponse<ApprovalResponse> {
        var foundDeliverable: Deliverable? = null
        var foundRevision: RevisionView? = null
        val scope = projects.lockForWriteAuthorized(projectId, actor, expectedVersion) { locked ->
            // ① 하위 소속 (404): 산출물과 그 소속 리비전
            val deliverable = deliverables.requireInProject(projectId, deliverableId)
            foundDeliverable = deliverable
            val revision = findRevisionOf(projectId, deliverable, revisionId)
            foundRevision = revision
            // ② 행위 권한 (403)
            requireRevisionAuthor(locked, deliverable, actor)
        }
        scope.requireWritable()
        val deliverable = checkNotNull(foundDeliverable)
        val revision = checkNotNull(foundRevision)

        requireOpen(gates.requireGate(projectId, deliverable.gateId), "OPEN 상태의 게이트에서만 산출물을 상신할 수 있습니다.")
        val latest = revisions.findLatest(PmsRefs.deliverable(deliverable.id))
        if (latest?.id != revision.id || deliverable.currentRevisionId != revision.id) {
            throw PlmException.invalidTransition("최신 개정만 상신할 수 있습니다.")
        }
        // 이미 결재가 진행 중이면 상태 전이 오류보다 먼저 APPROVAL_PENDING으로 거부한다.
        if (deliverable.activeRequestId != null) {
            throw PlmException(ErrorCode.APPROVAL_PENDING, "이미 진행 중인 결재가 있습니다.")
        }
        if (revision.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("DRAFT 상태의 최신 개정만 상신할 수 있습니다.")
        }
        validateApprovers(projectId, request.approverIds, actor)

        val approval = engine.submit(
            SubmitApprovalCommand(
                subject = PmsRefs.deliverable(deliverable.id, revision.id),
                scope = PmsRefs.scope(projectId),
                subjectTitle = "${deliverable.title} ${revision.revisionLabel}",
                approverIds = request.approverIds,
                requester = actor,
            ),
        )
        val version = projects.finishWrite(projectId)
        return ProjectWriteResponse(projectId, version, ApprovalResponse.of(approval, version))
    }

    /** 감사 기록을 남기고 프로젝트 버전을 올린다. 새 버전을 돌려준다. */
    private fun finish(deliverable: Deliverable, action: String, before: String?, after: String, actor: Actor): Long {
        audit.record(
            actorId = actor.userId,
            scope = PmsRefs.scope(deliverable.projectId),
            subject = PmsRefs.deliverable(deliverable.id),
            action = action,
            beforeState = before,
            afterState = after,
        )
        return projects.finishWrite(deliverable.projectId)
    }

    private fun findRevisionOf(projectId: String, deliverable: Deliverable, revisionId: String): RevisionView {
        val revision = EntityIds.findCanonical(revisionId) { revisions.find(it) } ?: throw PlmException.notFound("리비전을 찾을 수 없습니다.")
        if (revision.ownerRef.withoutRevision() != PmsRefs.deliverable(deliverable.id)) {
            throw PlmException.notFound("산출물의 리비전을 찾을 수 없습니다.")
        }
        return revision
    }

    private fun requirePm(scope: LockedProjectScope) {
        if (scope.role != ProjectRole.PM) throw PlmException.forbidden("PM만 산출물을 관리할 수 있습니다.")
    }

    private fun requireRevisionAuthor(scope: LockedProjectScope, deliverable: Deliverable, actor: Actor) {
        val allowed = scope.role == ProjectRole.PM ||
            (scope.role == ProjectRole.MEMBER && deliverable.ownerId == actor.userId)
        if (!allowed) throw PlmException.forbidden("PM 또는 산출물 소유 MEMBER만 개정을 작성할 수 있습니다.")
    }

    private fun requireOpen(gate: GateView, message: String) {
        if (gate.status != GateStatus.OPEN) throw PlmException.invalidTransition(message)
    }

    private fun requireNotPending(deliverable: Deliverable) {
        if (deliverable.activeRequestId != null) {
            throw PlmException.invalidTransition("결재 중인 산출물은 변경할 수 없습니다.")
        }
        val latest = revisions.findLatest(PmsRefs.deliverable(deliverable.id))
        if (latest?.lifecycleState == LifecycleState.IN_REVIEW) {
            throw PlmException.invalidTransition("결재 중인 산출물은 변경할 수 없습니다.")
        }
    }

    /** 산출물 소유자는 활성 프로젝트 멤버 가운데 PM 또는 MEMBER 역할이어야 한다. */
    private fun requireEligibleOwner(projectId: String, ownerId: String) {
        val member = projects.findMember(projectId, ownerId) ?: throw ineligibleOwner(ownerId, "소유자는 활성 프로젝트 멤버여야 합니다.")
        if (member.role != ProjectRole.PM && member.role != ProjectRole.MEMBER) {
            throw ineligibleOwner(ownerId, "소유자는 PM 또는 MEMBER 역할의 멤버여야 합니다.")
        }
    }

    private fun ineligibleOwner(ownerId: String, message: String) =
        PlmException.invalidInput("소유자를 확인하세요.", Violation(ViolationCode.REFERENCE_NOT_FOUND, message, "ownerId", ownerId))

    /**
     * 결재자 전원이 활성 프로젝트 멤버이면서 role=APPROVER인지 확인한다.
     *
     * 자기결재·중복·인원 범위 위반은 engine과 같은 코드로, 멤버·역할 미충족은 APPROVER_NOT_ELIGIBLE로 모은다.
     * 하나라도 미충족이면 400이며 요청·단계·감사·대상 상태는 바뀌지 않는다.
     */
    private fun validateApprovers(projectId: String, approverIds: List<String>, actor: Actor) {
        if (approverIds.isEmpty() || approverIds.size > ApprovalEngine.MAX_STEPS) {
            throw PlmException.invalidInput(
                ViolationCode.OUT_OF_RANGE,
                FIELD_APPROVERS,
                "결재자는 1~${ApprovalEngine.MAX_STEPS}명을 순서대로 지정합니다.",
            )
        }
        val violations = buildList {
            approverIds.groupingBy { it }.eachCount().filterValues { it > 1 }.keys.forEach {
                add(Violation(ViolationCode.DUPLICATE_APPROVER, "같은 결재자를 두 번 지정할 수 없습니다.", FIELD_APPROVERS, it))
            }
            if (actor.userId in approverIds) {
                add(Violation(ViolationCode.SELF_APPROVAL, "자신을 결재자로 지정할 수 없습니다.", FIELD_APPROVERS, actor.userId))
            }
            approverIds.distinct().filter { it != actor.userId }.forEach { id ->
                if (projects.findMember(projectId, id)?.role != ProjectRole.APPROVER) {
                    add(
                        Violation(
                            ViolationCode.APPROVER_NOT_ELIGIBLE,
                            "결재자는 활성 APPROVER 멤버여야 합니다.",
                            FIELD_APPROVERS,
                            id,
                        ),
                    )
                }
            }
        }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("결재자를 확인하세요.", *violations.toTypedArray())
    }

    private fun describe(deliverable: Deliverable): String =
        "title=${deliverable.title},owner=${deliverable.ownerId},required=${deliverable.required}"

    private companion object {
        const val TITLE_SUBJECT = "산출물"
        const val FIELD_APPROVERS = "approverIds"
        val NEW_REVISION_FROM = setOf(LifecycleState.IN_WORK, LifecycleState.REJECTED, LifecycleState.RELEASED)
    }
}
