package studio.plm.core.notification

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import java.time.Clock

enum class NotificationCategory { APPROVAL_REQUESTED, APPROVAL_APPROVED, APPROVAL_REJECTED, ASSIGNED }

/**
 * 보낼 알림을 업무와 같은 트랜잭션에 적는다. 업무가 롤백되면 함께 사라진다.
 *
 * 업무 잠금 뒤, `finishWrite` 앞에서 부른다. INSERT만 하며 조회나 잠금을 더하지 않는다. 문구에는 대상의 이름, 입력한 글,
 * 반려 의견을 넣지 않는다. 권한이 바뀐 뒤에도 알림은 남기 때문이다.
 */
@Service
class NotificationOutbox(private val rows: CoreNotificationOutboxRepository, private val clock: Clock) {

    /** 결재 차례나 결과. [seq]는 사건이 일어난 뒤 알릴 단계(요청)나 결정한 단계(결과)의 순번이다. */
    @Transactional(propagation = Propagation.MANDATORY)
    fun approval(category: NotificationCategory, approvalId: String, seq: Int, scope: ScopeRef, recipientId: String) {
        val (title, message) = when (category) {
            NotificationCategory.APPROVAL_REQUESTED -> "결재 요청이 도착했습니다" to "내 결재 차례입니다. 내용을 확인하고 결정하세요."
            NotificationCategory.APPROVAL_APPROVED -> "결재가 승인되었습니다" to "상신한 결재가 최종 승인되었습니다."
            NotificationCategory.APPROVAL_REJECTED -> "결재가 반려되었습니다" to "상신한 결재가 반려되었습니다. 결재함에서 의견을 확인하세요."
            NotificationCategory.ASSIGNED -> error("담당 알림은 assigned로 적습니다.")
        }
        append("$approvalId/$seq/$category", category, title, message, ExternalArtifactRef(scope.module, TARGET_APPROVAL, approvalId), scope, recipientId)
    }

    /**
     * 담당자·소유자 지정. 값이 그대로이거나, 비웠거나, 본인이 자신을 지정했으면 적지 않는다.
     *
     * @param scopeVersion 이번 쓰기 전의 범위 버전. 같은 사람을 다시 지정해도 다른 사건이 되게 한다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun assigned(actor: Actor, before: String?, after: String?, target: ExternalArtifactRef, scope: ScopeRef, scopeVersion: Long) {
        if (after == null || after == before || after == actor.userId) return
        append(
            "${target.module}/${target.entityType}/${target.entityId}/v$scopeVersion", NotificationCategory.ASSIGNED,
            "담당자로 지정되었습니다", "새로 담당하게 된 항목이 있습니다. 내용을 확인하세요.", target, scope, after,
        )
    }

    private fun append(
        eventKey: String,
        category: NotificationCategory,
        title: String,
        message: String,
        target: ExternalArtifactRef,
        scope: ScopeRef,
        recipientId: String,
    ) {
        rows.save(
            CoreNotificationOutbox(
                recipientId = recipientId,
                eventKey = eventKey,
                category = category.name,
                title = title,
                message = message,
                targetModule = target.module,
                targetType = target.entityType,
                targetId = target.entityId,
                scopeId = scope.id,
                createdAt = clock.nowUtc(),
            ),
        )
    }

    companion object {
        const val TARGET_APPROVAL = "APPROVAL"
    }
}
