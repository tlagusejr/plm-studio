package studio.plm.core.approval

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.notification.NotificationCategory
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import java.time.Clock

data class SubmitApprovalCommand(
    val subject: ExternalArtifactRef,
    val scope: ScopeRef,
    /** 상신 시점의 표시 제목. 결재함에서 대상 모듈을 다시 조회하지 않도록 보존한다. */
    val subjectTitle: String,
    /** 결재 순서대로 1~3명. */
    val approverIds: List<String>,
    val requester: Actor,
)

/**
 * 공통 순차 결재 엔진.
 *
 * 모든 메서드는 호출한 업무 서비스의 트랜잭션에 참여한다(MANDATORY). scope 잠금·멤버 권한·버전 확인은
 * 호출자 책임이며, 엔진은 결재선·담당자·상태 전이와 대상 콜백을 책임진다.
 */
@Service
class ApprovalEngine(
    private val requests: ApprovalRequestRepository,
    private val steps: ApprovalStepRepository,
    private val users: UserService,
    private val audit: AuditLogService,
    private val targetHandlers: ObjectProvider<ApprovalTargetHandler>,
    private val clock: Clock,
    private val notifications: NotificationOutbox,
) {
    @Transactional(propagation = Propagation.MANDATORY)
    fun submit(command: SubmitApprovalCommand): ApprovalView {
        val handler = targetHandlerFor(command.subject)
        validateApprovers(command)
        if (command.subjectTitle.isBlank()) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "subjectTitle", "결재 대상 제목이 필요합니다.")
        }
        if (requests.existsByPendingKey(ApprovalRequest.pendingKeyOf(command.subject))) {
            throw PlmException(ErrorCode.APPROVAL_PENDING, "이미 진행 중인 결재가 있습니다.")
        }

        val now = clock.nowUtc()
        val request = requests.save(
            ApprovalRequest(
                subject = command.subject,
                scope = command.scope,
                subjectTitle = command.subjectTitle.take(MAX_TITLE_LENGTH),
                requesterId = command.requester.userId,
                submittedAt = now,
            ),
        )
        val line = steps.saveAll(command.approverIds.mapIndexed { index, id -> ApprovalStep(request.id, index + 1, id) })
        // 대상 콜백이 active_request_id FK를 연결할 수 있도록 먼저 INSERT를 확정한다.
        requests.flush()

        handler.onSubmitted(transition(request, command.requester, null, now))
        recordAudit(request, command.requester, "APPROVAL_SUBMITTED", null)
        notify(request, NotificationCategory.APPROVAL_REQUESTED, 1, command.approverIds.first())
        return request.toView(line)
    }

    /**
     * 승인·반려·회수를 적용한다. 요청 → 단계 순으로 잠그고 최신 상태에서 권한과 전이를 다시 확인한다.
     *
     * @param expectedScope 쓰기 전에 읽은 scope. 실제 요청과 다르면 거부한다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun decide(
        approvalId: String,
        expectedScope: ScopeRef,
        decision: ApprovalDecision,
        actor: Actor,
        comment: String?,
    ): ApprovalView {
        val request = requests.findByIdForUpdate(approvalId)
            ?.takeIf { it.scopeRef == expectedScope }
            ?: throw PlmException.notFound("결재 요청을 찾을 수 없습니다.")
        val line = steps.findByRequestIdForUpdate(approvalId)
        val handler = targetHandlerFor(request.subjectRef)
        val note = normalizeComment(comment, required = decision == ApprovalDecision.REJECT)
        val now = clock.nowUtc()

        when (decision) {
            ApprovalDecision.APPROVE -> approve(request, line, actor, note, handler)
            ApprovalDecision.REJECT -> reject(request, line, actor, note, handler)
            ApprovalDecision.WITHDRAW -> {
                if (request.requesterId != actor.userId) throw PlmException.forbidden("상신자만 결재를 회수할 수 있습니다.")
                requirePending(request)
                cancelUndecided(line)
                request.complete(ApprovalStatus.WITHDRAWN, now)
                handler.onWithdrawn(transition(request, actor, note, now))
                recordAudit(request, actor, "APPROVAL_WITHDRAWN", ApprovalStatus.PENDING)
            }
        }
        requests.flush()
        return request.toView(line)
    }

    private fun approve(
        request: ApprovalRequest,
        line: List<ApprovalStep>,
        actor: Actor,
        comment: String?,
        handler: ApprovalTargetHandler,
    ) {
        val current = currentStepOf(request, line, actor)
        val now = clock.nowUtc()
        current.decide(ApprovalStepStatus.APPROVED, comment, now)
        val next = line.firstOrNull { it.seq == current.seq + 1 }
        if (next != null) {
            next.open()
            request.advanceTo(next.seq)
            recordAudit(request, actor, "APPROVAL_STEP_APPROVED", ApprovalStatus.PENDING)
            notify(request, NotificationCategory.APPROVAL_REQUESTED, next.seq, next.approverId)
            return
        }
        request.complete(ApprovalStatus.APPROVED, now)
        handler.onApproved(transition(request, actor, comment, now))
        recordAudit(request, actor, "APPROVAL_APPROVED", ApprovalStatus.PENDING)
        notify(request, NotificationCategory.APPROVAL_APPROVED, current.seq, request.requesterId)
    }

    private fun reject(
        request: ApprovalRequest,
        line: List<ApprovalStep>,
        actor: Actor,
        comment: String?,
        handler: ApprovalTargetHandler,
    ) {
        val current = currentStepOf(request, line, actor)
        val now = clock.nowUtc()
        current.decide(ApprovalStepStatus.REJECTED, comment, now)
        cancelUndecided(line)
        request.complete(ApprovalStatus.REJECTED, now)
        handler.onRejected(transition(request, actor, comment, now))
        recordAudit(request, actor, "APPROVAL_REJECTED", ApprovalStatus.PENDING)
        notify(request, NotificationCategory.APPROVAL_REJECTED, current.seq, request.requesterId)
    }

    /** 결재선 참여 → 요청 상태 → 현재 순번 순으로 확인한다. */
    private fun currentStepOf(request: ApprovalRequest, line: List<ApprovalStep>, actor: Actor): ApprovalStep {
        if (request.requesterId == actor.userId) throw PlmException.forbidden("자신이 올린 결재는 결정할 수 없습니다.")
        if (line.none { it.approverId == actor.userId }) throw PlmException.forbidden("이 결재의 결재자가 아닙니다.")
        requirePending(request)
        val current = line.single { it.seq == request.currentSeq }
        if (current.approverId != actor.userId) throw PlmException.forbidden("현재 결재 순번이 아닙니다.")
        check(current.status == ApprovalStepStatus.PENDING) { "현재 결재 단계의 상태가 올바르지 않습니다." }
        return current
    }

    private fun requirePending(request: ApprovalRequest) {
        if (request.status != ApprovalStatus.PENDING) throw PlmException.invalidTransition("이미 처리가 끝난 결재입니다.")
    }

    private fun cancelUndecided(line: List<ApprovalStep>) {
        line.filter { it.status == ApprovalStepStatus.PENDING || it.status == ApprovalStepStatus.WAITING }.forEach { it.cancel() }
    }

    private fun validateApprovers(command: SubmitApprovalCommand) {
        val ids = command.approverIds
        if (ids.isEmpty() || ids.size > MAX_STEPS) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, FIELD_APPROVERS, "결재자는 1~${MAX_STEPS}명을 순서대로 지정합니다.")
        }
        val violations = buildList {
            ids.groupingBy { it }.eachCount().filterValues { it > 1 }.keys.forEach {
                add(Violation(ViolationCode.DUPLICATE_APPROVER, "같은 결재자를 두 번 지정할 수 없습니다.", FIELD_APPROVERS, it))
            }
            if (command.requester.userId in ids) {
                add(Violation(ViolationCode.SELF_APPROVAL, "자신을 결재자로 지정할 수 없습니다.", FIELD_APPROVERS, command.requester.userId))
            }
            val active = users.findActiveIds(ids)
            ids.distinct().filterNot { it in active }.forEach {
                add(Violation(ViolationCode.APPROVER_NOT_ELIGIBLE, "활성 사용자가 아닌 결재자입니다.", FIELD_APPROVERS, it))
            }
        }
        if (violations.isNotEmpty()) {
            throw PlmException.invalidInput("결재자를 확인하세요.", *violations.toTypedArray())
        }
    }

    private fun normalizeComment(raw: String?, required: Boolean): String? {
        val comment = raw?.trim()?.takeIf { it.isNotEmpty() }
        if (required && comment == null) {
            throw PlmException.invalidInput(ViolationCode.COMMENT_REQUIRED, "comment", "반려 사유를 입력하세요.")
        }
        if (comment != null && comment.length > MAX_COMMENT_LENGTH) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "comment", "의견은 ${MAX_COMMENT_LENGTH}자 이하입니다.")
        }
        return comment
    }

    /** 0개나 2개 이상은 조립 오류다. 상태를 바꾸기 전에 중단해 트랜잭션 전체를 롤백시킨다. */
    private fun targetHandlerFor(subject: ExternalArtifactRef): ApprovalTargetHandler {
        val type = SubjectType(subject.module, subject.entityType)
        val matched = targetHandlers.orderedStream().filter { it.supports(type) }.toList()
        check(matched.size == 1) { "결재 대상 $type 의 ApprovalTargetHandler는 정확히 1개여야 합니다(현재 ${matched.size}개)." }
        return matched.single()
    }

    private fun transition(request: ApprovalRequest, actor: Actor, comment: String?, at: java.time.Instant) =
        ApprovalTransitionContext(request.id, request.subjectRef, request.scopeRef, request.requesterId, actor, comment, at)

    private fun notify(request: ApprovalRequest, category: NotificationCategory, seq: Int, recipientId: String) =
        notifications.approval(category, request.id, seq, request.scopeRef, recipientId)

    private fun recordAudit(request: ApprovalRequest, actor: Actor, action: String, before: ApprovalStatus?) {
        audit.record(
            actorId = actor.userId,
            scope = request.scopeRef,
            subject = request.subjectRef,
            action = action,
            beforeState = before?.name,
            afterState = request.status.name,
        )
    }

    companion object {
        const val MAX_STEPS = 3
        const val MAX_COMMENT_LENGTH = 1000
        private const val MAX_TITLE_LENGTH = 255
        private const val FIELD_APPROVERS = "approverIds"
    }
}
