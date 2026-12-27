package studio.plm.core.notification

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.Modifying
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.Repository
import java.time.Instant

/** 받는 사람에게 보이는 알림. 행은 [InAppNotificationChannel]만 넣고, 앱은 읽은 시각만 바꾼다. */
@Entity
@Table(name = "core_notification")
class CoreNotification(
    @Id
    @Column(name = "id", length = 36, nullable = false, updatable = false)
    val id: String,
    @Column(name = "recipient_id", length = 36, nullable = false, updatable = false)
    val recipientId: String,
    @Column(name = "event_key", length = 200, nullable = false, updatable = false)
    val eventKey: String,
    @Column(name = "category", length = 32, nullable = false, updatable = false)
    val category: String,
    @Column(name = "title", length = 200, nullable = false, updatable = false)
    val title: String,
    @Column(name = "message", length = 1000, nullable = false, updatable = false)
    val message: String,
    @Column(name = "target_module", length = 32, nullable = false, updatable = false)
    val targetModule: String,
    @Column(name = "target_type", length = 64, nullable = false, updatable = false)
    val targetType: String,
    @Column(name = "target_id", length = 64, nullable = false, updatable = false)
    val targetId: String,
    @Column(name = "scope_id", length = 64, nullable = false, updatable = false)
    val scopeId: String,
    @Column(name = "read_at")
    val readAt: Instant?,
    @Column(name = "created_at", nullable = false, updatable = false)
    val createdAt: Instant,
)

/** 받는 사람을 조건에 넣지 않는 것은 [findUnreadIds]의 결과를 받는 [markAllRead]뿐이다. */
interface CoreNotificationRepository : Repository<CoreNotification, String> {
    fun findByRecipientIdOrderByCreatedAtDescIdDesc(recipientId: String, limit: Limit): List<CoreNotification>

    fun countByRecipientIdAndReadAtIsNull(recipientId: String): Long

    fun existsByIdAndRecipientId(id: String, recipientId: String): Boolean

    @Query("select n.id from CoreNotification n where n.recipientId = :recipientId and n.readAt is null order by n.id")
    fun findUnreadIds(recipientId: String): List<String>

    /** 처음 읽은 시각을 유지하도록 안 읽은 행만 바꾼다. */
    @Modifying
    @Query("update CoreNotification n set n.readAt = :at where n.id = :id and n.recipientId = :recipientId and n.readAt is null")
    fun markRead(id: String, recipientId: String, at: Instant): Int

    /** 받는 사람을 조건에 넣으면 DB가 보조 인덱스로 잠가 [markRead]와 순서가 어긋날 수 있다. 기본 키로만 찾는다. */
    @Modifying
    @Query("update CoreNotification n set n.readAt = :at where n.id in :ids and n.readAt is null")
    fun markAllRead(ids: Collection<String>, at: Instant): Int
}
