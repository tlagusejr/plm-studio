package studio.plm.app.notification

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.DisposableBean
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.context.event.EventListener
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.stereotype.Component
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.notification.CoreNotificationOutbox.Companion.FAILED
import studio.plm.core.notification.CoreNotificationOutbox.Companion.PENDING
import studio.plm.core.notification.NotificationChannel
import studio.plm.core.notification.NotificationDelivery
import studio.plm.core.time.nowUtc
import java.sql.ResultSet
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.sql.DataSource
import kotlin.concurrent.thread

/**
 * 대기 행을 알림으로 옮기는 작업자. 서버마다 스레드 하나와 전용 DB 연결 하나를 쓴다.
 *
 * 업무용 풀을 쓰지 않으므로 풀이 가득 차도 서로 기다리지 않는다. 여러 서버가 같은 행을 읽어도 횟수를 먼저 올린 쪽만 처리한다.
 * 로그와 `last_error`에는 오류 종류와 대기 행 ID만 남긴다.
 */
@Component
class NotificationRelay(
    private val businessDataSource: DataSource,
    private val channel: NotificationChannel,
    private val clock: Clock,
) : DisposableBean {
    private val log = LoggerFactory.getLogger(javaClass)
    private val stopping = CountDownLatch(1)
    private var pool: HikariDataSource? = null
    private var worker: Thread? = null

    @EventListener(ApplicationReadyEvent::class)
    @Synchronized
    fun start() {
        if (worker != null || stopping.count == 0L) return
        val source = HikariDataSource(dedicatedConfig(businessDataSource.unwrap(HikariDataSource::class.java)))
        pool = source
        val session = RelaySession(source, channel, clock)
        worker = thread(name = "notification-relay", isDaemon = true) { run(session) }
    }

    /** 진행 중인 한 묶음이 끝나기를 기다린다. 파일 H2는 인터럽트를 받으면 DB를 닫으므로 스레드를 인터럽트하지 않는다. */
    @Synchronized
    override fun destroy() {
        stopping.countDown()
        worker?.join(STOP_WAIT.toMillis())
        pool?.close()
    }

    private fun run(session: RelaySession) {
        var failing = false
        do {
            try {
                session.deliverDue { stopping.count == 0L }
                if (failing) log.info("알림 전달을 다시 시작했습니다.")
                failing = false
            } catch (e: Exception) {
                // DB가 끊긴 동안 2초마다 같은 로그를 쌓지 않는다.
                if (!failing && stopping.count > 0) log.warn("알림 대기 행을 읽지 못했습니다. 계속 다시 시도합니다. error={}", e.javaClass.simpleName)
                failing = true
            }
        } while (!stopping.await(POLL_INTERVAL.toMillis(), TimeUnit.MILLISECONDS))
    }

    companion object {
        private val POLL_INTERVAL = Duration.ofSeconds(2)
        private val STOP_WAIT = Duration.ofSeconds(10)

        /** 업무용 풀의 주소·계정·초기화 SQL을 그대로 쓰고 연결 수만 하나로 줄인다. */
        internal fun dedicatedConfig(business: HikariDataSource) = HikariConfig().also {
            business.copyStateTo(it)
            it.poolName = "notification-relay"
            it.maximumPoolSize = 1
            it.minimumIdle = 1
            it.isAutoCommit = true
            it.isRegisterMbeans = false
            // 업무용 풀의 지표에 섞이지 않게 한다.
            it.metricsTrackerFactory = null
            // 시작할 때 DB가 잠시 끊겨도 앱을 멈추지 않는다.
            it.initializationFailTimeout = -1
        }
    }
}

/** 한 작업자의 전달 처리. 시각은 모두 UTC로 저장한다. */
internal class RelaySession(source: DataSource, private val channel: NotificationChannel, private val clock: Clock) {
    private val log = LoggerFactory.getLogger(NotificationRelay::class.java)
    private val jdbc = JdbcTemplate(source)
    private val tx = TransactionTemplate(DataSourceTransactionManager(source))

    data class DueRow(val notification: NotificationDelivery, val attempts: Int) {
        val id get() = notification.id
    }

    /** 때가 된 행을 오래된 순으로 한 묶음 처리한다. 한 건이 실패해도 나머지를 계속한다. */
    fun deliverDue(stop: () -> Boolean = { false }) {
        for (row in findDue()) {
            if (stop()) return
            try {
                process(row)
            } catch (e: Exception) {
                log.warn("알림 대기 행을 처리하지 못했습니다. outboxId={} error={}", row.id, e.javaClass.simpleName)
            }
        }
    }

    fun findDue(): List<DueRow> = jdbc.query(
        """
        select id, recipient_id, event_key, category, title, message, target_module, target_type, target_id, scope_id, created_at, attempts
        from core_notification_outbox where status = ? and next_attempt_at <= ? order by next_attempt_at, id limit $BATCH_SIZE
        """.trimIndent(),
        { rs, _ -> rs.toRow() },
        PENDING, utc(clock.nowUtc()),
    )

    fun process(row: DueRow) {
        if (row.attempts >= MAX_ATTEMPTS) {
            // 마지막 시도 중에 서버가 멈췄다.
            fail(row.id, row.attempts, INTERRUPTED)
            return
        }
        val attempt = claim(row) ?: return
        try {
            tx.executeWithoutResult {
                channel.deliver(row.notification, jdbc)
                if (!remove(row.id, attempt)) {
                    it.setRollbackOnly()
                    log.info("다른 작업자가 넘겨받아 전달을 취소했습니다. outboxId={} attempt={}", row.id, attempt)
                }
            }
        } catch (e: Exception) {
            val error = e.javaClass.simpleName.take(MAX_ERROR)
            if (attempt >= MAX_ATTEMPTS) {
                fail(row.id, attempt, error)
            } else {
                log.warn("알림을 전달하지 못해 다시 시도합니다. outboxId={} attempt={} error={}", row.id, attempt, error)
                jdbc.update("update core_notification_outbox set last_error = ? where id = ? and status = ? and attempts = ?", error, row.id, PENDING, attempt)
            }
        }
    }

    /**
     * 횟수와 다음 시각을 먼저 저장해 선점한다. 다른 서버가 먼저 가져갔으면 null이다.
     *
     * 처리하다 서버가 꺼져도 횟수가 남고, 다음 시각이 지나면 어느 서버든 다시 처리한다.
     */
    fun claim(row: DueRow): Int? {
        val attempt = row.attempts + 1
        val claimed = jdbc.update(
            "update core_notification_outbox set attempts = ?, next_attempt_at = ? where id = ? and status = ? and attempts = ?",
            attempt, utc(clock.nowUtc() + RETRY_DELAYS[minOf(attempt, RETRY_DELAYS.size) - 1]), row.id, PENDING, row.attempts,
        )
        return attempt.takeIf { claimed == 1 }
    }

    /**
     * 아직 내 선점일 때만 대기 행을 지운다. 늦게 돌아온 사이 다른 작업자가 다시 선점했거나 실패로 남겼으면 false다.
     *
     * 행이 이미 없으면 다른 작업자가 전달까지 커밋한 것이다. 이때 내 알림 추가는 중복으로 걸러져 되돌릴 것이 없다.
     */
    private fun remove(id: String, attempt: Int): Boolean =
        jdbc.update("delete from core_notification_outbox where id = ? and status = ? and attempts = ?", id, PENDING, attempt) == 1 ||
            jdbc.queryForObject("select count(*) from core_notification_outbox where id = ?", Int::class.java, id) == 0

    private fun fail(id: String, attempts: Int, error: String) {
        val failed = jdbc.update(
            "update core_notification_outbox set status = ?, last_error = ? where id = ? and status = ? and attempts = ?",
            FAILED, error, id, PENDING, attempts,
        )
        if (failed == 1) log.error("알림 전달을 {}회 실패해 멈췄습니다. outboxId={} error={}", attempts, id, error)
    }

    private fun ResultSet.toRow() = DueRow(
        NotificationDelivery(
            id = getString("id"),
            recipientId = getString("recipient_id"),
            eventKey = getString("event_key"),
            category = getString("category"),
            title = getString("title"),
            message = getString("message"),
            targetModule = getString("target_module"),
            targetType = getString("target_type"),
            targetId = getString("target_id"),
            scopeId = getString("scope_id"),
            createdAt = getObject("created_at", LocalDateTime::class.java).toInstant(ZoneOffset.UTC),
        ),
        getInt("attempts"),
    )

    private fun utc(at: Instant) = LocalDateTime.ofInstant(at, ZoneOffset.UTC)

    companion object {
        const val BATCH_SIZE = 50
        const val MAX_ATTEMPTS = 5
        const val INTERRUPTED = "INTERRUPTED"
        private const val MAX_ERROR = 64

        /** 1~4번째 시도가 실패한 뒤의 간격. 마지막 시도는 중단됐는지 판정할 때까지 가장 긴 간격을 둔다. */
        val RETRY_DELAYS: List<Duration> = listOf(Duration.ofSeconds(10), Duration.ofMinutes(1), Duration.ofMinutes(5), Duration.ofMinutes(30))
    }
}
