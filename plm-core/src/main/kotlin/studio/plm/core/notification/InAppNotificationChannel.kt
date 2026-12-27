package studio.plm.core.notification

import org.springframework.dao.DuplicateKeyException
import org.springframework.jdbc.core.JdbcOperations
import org.springframework.stereotype.Component
import java.time.LocalDateTime
import java.time.ZoneOffset

/** 앱 안의 알림 목록에 넣는다. */
@Component
class InAppNotificationChannel : NotificationChannel {
    override fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations) {
        try {
            jdbc.update(
                """
                insert into core_notification
                    (id, recipient_id, event_key, category, title, message, target_module, target_type, target_id, scope_id, read_at, created_at)
                values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)
                """.trimIndent(),
                notification.id, notification.recipientId, notification.eventKey, notification.category, notification.title, notification.message,
                notification.targetModule, notification.targetType, notification.targetId, notification.scopeId,
                // Hibernate와 같이 UTC 값을 그대로 저장한다. Timestamp를 넘기면 JVM 시간대로 바뀔 수 있다.
                LocalDateTime.ofInstant(notification.createdAt, ZoneOffset.UTC),
            )
        } catch (_: DuplicateKeyException) {
            // 같은 사건을 이미 전달했다(UNIQUE event_key + recipient_id).
        }
    }
}
