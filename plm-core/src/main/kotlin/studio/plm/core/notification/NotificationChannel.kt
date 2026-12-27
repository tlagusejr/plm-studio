package studio.plm.core.notification

import org.springframework.jdbc.core.JdbcOperations
import java.time.Instant

/** 대기 행에서 읽은 전달할 알림. [id]는 대기 행의 ID이며 알림의 ID로도 쓴다. */
data class NotificationDelivery(
    val id: String,
    val recipientId: String,
    val eventKey: String,
    val category: String,
    val title: String,
    val message: String,
    val targetModule: String,
    val targetType: String,
    val targetId: String,
    val scopeId: String,
    val createdAt: Instant,
)

/** 알림을 받는 사람에게 전달하는 방법. */
interface NotificationChannel {
    /**
     * 전달 작업자의 트랜잭션에 참여한다. 대기 행 삭제와 함께 커밋되도록 받은 [jdbc]만 쓴다.
     *
     * 실패하면 예외를 던진다. 같은 사건을 이미 전달했으면 그대로 끝낸다.
     */
    fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations)
}
