package studio.plm.core.notification

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.Immutable
import org.springframework.data.repository.Repository
import studio.plm.core.persistence.ImmutableEntity
import java.time.Instant
import java.util.UUID

/**
 * 업무 트랜잭션이 적는 전달 대기 행. 받는 사람마다 한 행이다.
 *
 * JPA로는 추가만 한다. 선점·재시도·삭제는 앱의 전달 작업자가 업무용 풀과 떨어진 전용 연결에서 JDBC로 처리한다.
 */
@Entity
@Immutable
@Table(name = "core_notification_outbox")
class CoreNotificationOutbox(
    @Column(name = "recipient_id", length = 36, nullable = false)
    val recipientId: String,
    @Column(name = "event_key", length = 200, nullable = false)
    val eventKey: String,
    @Column(name = "category", length = 32, nullable = false)
    val category: String,
    title: String,
    message: String,
    @Column(name = "target_module", length = 32, nullable = false)
    val targetModule: String,
    @Column(name = "target_type", length = 64, nullable = false)
    val targetType: String,
    @Column(name = "target_id", length = 64, nullable = false)
    val targetId: String,
    @Column(name = "scope_id", length = 64, nullable = false)
    val scopeId: String,
    @Column(name = "created_at", nullable = false)
    val createdAt: Instant,
    @Id
    @Column(name = "id", length = 36, nullable = false)
    private val id: String = UUID.randomUUID().toString(),
) : ImmutableEntity<String>() {
    @Column(name = "title", length = MAX_TITLE, nullable = false)
    val title: String = title.fit(MAX_TITLE)

    @Column(name = "message", length = MAX_MESSAGE, nullable = false)
    val message: String = message.fit(MAX_MESSAGE)

    @Column(name = "status", length = 16, nullable = false)
    val status: String = PENDING

    @Column(name = "attempts", nullable = false)
    val attempts: Int = 0

    @Column(name = "next_attempt_at", nullable = false)
    val nextAttemptAt: Instant = createdAt

    @Column(name = "last_error", length = 64)
    val lastError: String? = null

    override fun getId(): String = id

    companion object {
        const val PENDING = "PENDING"
        const val FAILED = "FAILED"
        const val MAX_TITLE = 200
        const val MAX_MESSAGE = 1000

        /** 길이를 맞춘다. 이모지 같은 서로게이트 쌍의 앞쪽만 남으면 DB가 거부하므로 함께 뺀다. */
        private fun String.fit(max: Int): String =
            if (length <= max) this else take(max).let { if (it.last().isHighSurrogate()) it.dropLast(1) else it }
    }
}

/** 추가만 연다. */
interface CoreNotificationOutboxRepository : Repository<CoreNotificationOutbox, String> {
    fun save(row: CoreNotificationOutbox): CoreNotificationOutbox
}
