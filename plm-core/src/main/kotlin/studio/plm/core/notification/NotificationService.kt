package studio.plm.core.notification

import org.springframework.data.domain.Limit
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import java.time.Clock
import java.time.Instant

data class NotificationView(
    val id: String,
    val category: String,
    val title: String,
    val message: String,
    val targetModule: String,
    val targetType: String,
    val targetId: String,
    val scopeId: String,
    val readAt: Instant?,
    val createdAt: Instant,
)

/** 본인 알림의 조회와 읽음 처리. 시스템 관리자도 남의 알림은 볼 수 없다. */
@Service
class NotificationService(private val notifications: CoreNotificationRepository, private val clock: Clock) {

    /** 최신순. */
    @Transactional(readOnly = true)
    fun list(actor: Actor, limit: Int): List<NotificationView> {
        if (limit !in 1..MAX_LIMIT) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "limit", "조회 건수는 1~${MAX_LIMIT}입니다.")
        return notifications.findByRecipientIdOrderByCreatedAtDescIdDesc(actor.userId, Limit.of(limit)).map {
            NotificationView(it.id, it.category, it.title, it.message, it.targetModule, it.targetType, it.targetId, it.scopeId, it.readAt, it.createdAt)
        }
    }

    @Transactional(readOnly = true)
    fun unreadCount(actor: Actor): Long = notifications.countByRecipientIdAndReadAtIsNull(actor.userId)

    /** 이미 읽었으면 처음 읽은 시각을 둔다. */
    @Transactional
    fun markRead(actor: Actor, id: String) {
        val found = EntityIds.isCanonical(id) &&
            (notifications.markRead(id, actor.userId, clock.nowUtc()) > 0 || notifications.existsByIdAndRecipientId(id, actor.userId))
        if (!found) throw PlmException.notFound("알림을 찾을 수 없습니다.")
    }

    /**
     * 지금 안 읽은 알림을 모두 읽음으로 바꾼다.
     *
     * 받는 사람으로 찾아 한 번에 바꾸면 보조 인덱스와 기본 키의 잠금 순서가 [markRead]와 달라 교착할 수 있다. ID를 먼저 읽고 ID 순서로 바꾼다.
     */
    @Transactional
    fun markAllRead(actor: Actor) {
        val now = clock.nowUtc()
        notifications.findUnreadIds(actor.userId).chunked(UPDATE_CHUNK).forEach { notifications.markAllRead(it, now) }
    }

    companion object {
        const val DEFAULT_LIMIT = 20
        const val MAX_LIMIT = 100
        private const val UPDATE_CHUNK = 500
    }
}
