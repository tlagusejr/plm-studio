package studio.plm.it.notification

import com.zaxxer.hikari.HikariDataSource
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.junit.jupiter.api.io.TempDir
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.WebApplicationType
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.context.ApplicationContext
import org.springframework.jdbc.core.JdbcOperations
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DriverManagerDataSource
import studio.plm.PlmStudioApplication
import studio.plm.app.notification.NotificationRelay
import studio.plm.app.notification.RelaySession
import studio.plm.core.notification.InAppNotificationChannel
import studio.plm.core.notification.NotificationChannel
import studio.plm.core.notification.NotificationDelivery
import studio.plm.core.user.UserService
import studio.plm.it.pdm.PdmIntegrationTest
import java.nio.file.Path
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

/** 대기 행 전달: 중복 방지, 재시도와 중단, 전용 연결. 배경에서 도는 실제 작업자를 켜 둔 채 확인한다. */
@PdmIntegrationTest
@ExtendWith(OutputCaptureExtension::class)
class NotificationRelayTest : NotificationFixture() {
    @Autowired lateinit var dataSource: DataSource
    @Autowired lateinit var context: ApplicationContext
    @Autowired lateinit var channel: InAppNotificationChannel

    private val later get() = now().plusSeconds(3600)

    private fun session(channel: NotificationChannel = this.channel) = RelaySession(dataSource, channel, clock)

    @Test
    fun `두 작업자가 같은 대기 행을 동시에 처리해도 알림은 한 건이다`() {
        val recipient = uid(login())
        val scopeId = UUID.randomUUID().toString()
        repeat(20) { round ->
            val row = RelaySession.DueRow(delivery(recipient, scopeId), 0)
            enqueue(row.notification, later)
            race({ session().process(row) }, { session().process(row) })
            assertThat(delivered(scopeId)).describedAs("round $round").isEqualTo(round + 1)
            assertThat(waiting(scopeId)).isZero()
        }
    }

    @Test
    fun `느린 작업자가 처리하는 사이 다른 작업자가 전달해도 한 건이다`() {
        val n = delivery(uid(login()))
        enqueue(n, later)
        val slow = object : NotificationChannel {
            override fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations) {
                // 대기 시간이 지나 다른 서버가 다시 가져갔다.
                session().process(RelaySession.DueRow(n, 1))
                assertThat(delivered(n.scopeId)).isEqualTo(1)
                channel.deliver(notification, jdbc)
            }
        }
        session(slow).process(RelaySession.DueRow(n, 0))
        assertThat(delivered(n.scopeId)).isEqualTo(1)
        assertThat(waiting(n.scopeId)).isZero()
    }

    @Test
    fun `같은 사건이 두 번 적재돼도 받는 사람마다 한 건이다`() {
        val scopeId = UUID.randomUUID().toString()
        val key = "PMS/TASK/${UUID.randomUUID()}/v3"
        val people = List(2) { uid(login()) }
        (people + people).forEach { enqueue(delivery(it, scopeId, key)) }
        assertThat(sent(scopeId).map { it.recipient }).containsExactlyInAnyOrderElementsOf(people)
    }

    @Test
    fun `알림 저장이 실패해도 업무와 감사와 대기 행이 남고 원인이 풀리면 한 건만 전달한다`(output: CapturedOutput) {
        fun audits(p: Project) = jdbc.queryForList("select action from core_audit_log where scope_id = ?", String::class.java, p.id)
        // 알림이 정상일 때 같은 상신이 남기는 감사와 비교한다.
        val normal = newProject().also { submit(it, it.qa) }
        val p = newProject()
        val url = submittable(p)
        rejecting(p.id) { allow ->
            val approval = write(p, "POST", url, line(p.qa))["id"].asText()
            await("첫 실패") { outboxRow(p.id)["last_error"] != null }
            assertThat(call("GET", "/approvals/$approval", p.qa).expect(200)["status"].asText()).isEqualTo("PENDING")
            assertThat(audits(p)).contains("APPROVAL_SUBMITTED").containsExactlyInAnyOrderElementsOf(audits(normal))
            assertThat(outboxRow(p.id)).containsEntry("status", "PENDING").containsEntry("attempts", 1).containsEntry("last_error", "DataIntegrityViolationException")
            assertThat(delivered(p.id)).isZero()

            allow()
            pullForward(p.id)
            assertThat(sent(p.id).map { it.eventKey }).containsExactly("$approval/1/APPROVAL_REQUESTED")
        }
        val log = output.all.lines().filter { "outboxId=" in it }
        assertThat(log).isNotEmpty().allSatisfy { assertThat(it).doesNotContain(uid(p.qa), "결재 요청이 도착했습니다", "insert into") }
    }

    @Test
    fun `계속 실패하면 정해진 간격으로 다섯 번만 시도하고 되돌리면 전달한다`(output: CapturedOutput) {
        val n = delivery(uid(login()))
        rejecting(n.scopeId) { allow ->
            enqueue(n)
            for (attempt in 1..5) {
                await("$attempt 번째 실패") {
                    val row = outboxRow(n.scopeId)
                    row["attempts"] == attempt && (if (attempt == 5) row["status"] == "FAILED" else row["last_error"] != null)
                }
                if (attempt < 5) {
                    val delay = Duration.between(utc(now()), outboxRow(n.scopeId)["next_attempt_at"].let(::time))
                    val planned = listOf(10L, 60, 300, 1800)[attempt - 1]
                    assertThat(delay).isBetween(Duration.ofSeconds(planned - 5), Duration.ofSeconds(planned))
                    jdbc.update("update core_notification_outbox set last_error = null, next_attempt_at = ? where scope_id = ?", utc(now().minusSeconds(1)), n.scopeId)
                }
            }
            pullForward(n.scopeId)
            session().deliverDue()
            assertThat(outboxRow(n.scopeId)).containsEntry("status", "FAILED").containsEntry("attempts", 5)
            assertThat(delivered(n.scopeId)).isZero()

            allow()
            session().deliverDue()
            assertThat(delivered(n.scopeId)).isZero()
            jdbc.update("update core_notification_outbox set status = 'PENDING', attempts = 0 where scope_id = ?", n.scopeId)
            assertThat(sent(n.scopeId)).hasSize(1)
        }
        assertThat(output.all.lines().filter { "실패해 멈췄습니다" in it && n.id in it }).hasSize(1)
    }

    @Test
    fun `선점한 직후 멈춘 행은 대기 시간이 지나면 전달하고 다섯 번을 다 쓴 행은 실패로 남긴다`() {
        val claimed = delivery(uid(login()))
        enqueue(claimed, later)
        assertThat(session().claim(RelaySession.DueRow(claimed, 0))).isEqualTo(1)
        assertThat(session().claim(RelaySession.DueRow(claimed, 0))).isNull()
        assertThat(outboxRow(claimed.scopeId)).containsEntry("attempts", 1).containsEntry("last_error", null)
        pullForward(claimed.scopeId)
        assertThat(sent(claimed.scopeId)).hasSize(1)

        val exhausted = delivery(uid(login()))
        enqueue(exhausted, attempts = 5)
        await("실패 처리") { outboxRow(exhausted.scopeId)["status"] == "FAILED" }
        assertThat(outboxRow(exhausted.scopeId)).containsEntry("attempts", 5).containsEntry("last_error", "INTERRUPTED")
        assertThat(delivered(exhausted.scopeId)).isZero()
    }

    @Test
    fun `한 행이 실패해도 뒤의 행을 전달하고 대기 표를 잠시 읽지 못해도 작업자는 계속 돈다`(output: CapturedOutput) {
        // 없는 사용자라 외부 키가 거부한다.
        val broken = delivery(UUID.randomUUID().toString()).copy(createdAt = now().minusSeconds(60))
        val good = delivery(uid(login()))
        enqueue(broken)
        enqueue(good)
        assertThat(sent(good.scopeId)).hasSize(1)
        await("실패 기록") { outboxRow(broken.scopeId)["last_error"] != null }

        jdbc.execute("alter table core_notification_outbox rename to core_notification_outbox_away")
        try {
            await("조회 실패") { "알림 대기 행을 읽지 못했습니다" in output.all }
        } finally {
            jdbc.execute("alter table core_notification_outbox_away rename to core_notification_outbox")
        }
        val after = delivery(uid(login())).also(::enqueue)
        assertThat(sent(after.scopeId)).hasSize(1)
    }

    @Test
    fun `한 번에 오래된 순으로 50건까지 읽는다`() {
        val recipient = uid(login())
        val scopeId = UUID.randomUUID().toString()
        val base = now().minusSeconds(3600)
        // 커밋하지 않은 행은 배경 작업자에게 보이지 않는다.
        tx.executeWithoutResult {
            val ids = (59L downTo 0L).map { i -> delivery(recipient, scopeId).also { enqueue(it, base.plusSeconds(i)) }.id }.reversed()
            assertThat(session().findDue().map { it.id }).isEqualTo(ids.take(50))
            it.setRollbackOnly()
        }
    }

    @Test
    fun `업무용 풀이 가득 차도 전용 연결 하나로 전달한다`() {
        assertThat(context.getBeansOfType(DataSource::class.java)).hasSize(1)
        val business = dataSource.unwrap(HikariDataSource::class.java)
        val config = NotificationRelay.dedicatedConfig(business)
        assertThat(config.jdbcUrl).isEqualTo(business.jdbcUrl)
        assertThat(config.username).isEqualTo(business.username)
        assertThat(config.exceptionOverrideClassName).isEqualTo(business.exceptionOverrideClassName)
        assertThat(config.maximumPoolSize).isEqualTo(1)
        assertThat(config.poolName).isNotEqualTo(business.poolName)
        assertThat(business.maximumPoolSize).isEqualTo(10)

        val n = delivery(uid(login()))
        enqueue(n, later)
        val held = List(business.maximumPoolSize) { dataSource.connection }
        try {
            held.first().createStatement().use { statement ->
                statement.executeUpdate("update core_notification_outbox set next_attempt_at = created_at where id = '${n.id}'")
                await("전달") {
                    statement.executeQuery("select count(*) from core_notification where id = '${n.id}'").use { rows -> rows.next() && rows.getInt(1) == 1 }
                }
            }
        } finally {
            held.forEach { it.close() }
        }
    }

    @Test
    fun `앱을 다시 시작해도 남은 대기 행을 전달한다`(@TempDir dir: Path) {
        val url = "jdbc:h2:file:${dir.resolve("plm").toString().replace('\\', '/')};MODE=MySQL;DATABASE_TO_LOWER=TRUE"
        fun <T> app(block: (ApplicationContext) -> T): T =
            SpringApplicationBuilder(PlmStudioApplication::class.java).web(WebApplicationType.SERVLET).profiles("test")
                .run("--server.port=0", "--spring.datasource.url=$url", "--logging.level.root=WARN").use(block)

        // enqueue 등 도구가 이 테스트의 DB를 보도록 잠시 바꾼다.
        val shared = jdbc
        try {
            jdbc = JdbcTemplate(DriverManagerDataSource(url, "sa", ""))
            val n = app { first ->
                val user = first.getBean(UserService::class.java).create("restart-user", "재기동")
                delivery(user.id).also {
                    enqueue(it, later)
                    // 선점만 하고 서버가 꺼졌다.
                    assertThat(RelaySession(first.getBean(DataSource::class.java), channel, clock).claim(RelaySession.DueRow(it, 0))).isEqualTo(1)
                }
            }
            assertThat(outboxRow(n.scopeId)).containsEntry("attempts", 1)
            pullForward(n.scopeId)
            app { assertThat(sent(n.scopeId)).hasSize(1) }
        } finally {
            jdbc = shared
        }
    }

    @Test
    fun `다섯 번째 시도가 제때 끝나면 한 건을 전달한다`() = late().fifthAttemptInTime()

    @Test
    fun `알림을 추가하기 전에 멈춘 다섯 번째 작업자가 돌아와도 실패 행을 남긴다`() = late().fifthAttemptAfterFailed(stored = false)

    @Test
    fun `알림을 추가한 뒤 멈춘 다섯 번째 작업자가 돌아와도 실패 행을 남긴다`() = late().fifthAttemptAfterFailed(stored = true)

    @Test
    fun `알림을 추가하기 전에 멈춘 앞 회차가 돌아와도 다음 회차의 결과를 바꾸지 않는다`() = late().earlierAttemptAfterNewerFailure(stored = false)

    @Test
    fun `알림을 추가한 뒤 멈춘 앞 회차가 돌아와도 다음 회차의 결과를 바꾸지 않는다`() = late().earlierAttemptAfterNewerFailure(stored = true)

    @Test
    fun `다음 회차가 전달한 뒤 앞 회차가 돌아와도 한 건이다`() = late().earlierAttemptAfterTakeover()

    @Test
    fun `복구한 뒤 같은 첫 번째 선점에 이전 작업자의 오류를 적지 않는다`() = late().lateResultAfterRecovery(attempt = 1, stored = false, failing = true)

    @Test
    fun `복구한 뒤 같은 다섯 번째 선점을 이전 작업자의 오류로 멈추지 않는다`() = late().lateResultAfterRecovery(attempt = 5, stored = false, failing = true)

    @Test
    fun `알림을 추가하기 전에 멈춘 이전 작업자가 복구 뒤 같은 다섯 번째 선점을 지우지 않는다`() = late().lateResultAfterRecovery(attempt = 5, stored = false, failing = false)

    @Test
    fun `알림을 추가한 뒤 멈춘 이전 작업자가 복구 뒤 같은 다섯 번째 선점을 지우지 않는다`() = late().lateResultAfterRecovery(attempt = 5, stored = true, failing = false)

    @Test
    fun `복구 전에 읽은 네 번째 행으로 새 네 번째 선점을 만기 전에 가져가지 않는다`() = late().staleRetryRowAfterRecovery()

    @Test
    fun `복구 전에 읽은 만기 행으로 새 다섯 번째 선점을 중단 처리하지 않는다`() = late().staleExpiredRowAfterRecovery()

    @Test
    fun `복구한 알림을 실제 작업자가 전달하고 읽은 뒤 이전 작업자가 돌아와도 읽은 시각을 유지한다`() = late().lateResultAfterRecoveredRead()

    @Test
    fun `시계가 나노초까지 재도 자기 선점을 알아보고 오류를 남기고 전달한다`() = late().nanosecondClock()

    private fun late() = LateRelayCheck(this, dataSource, channel)

    private fun time(value: Any?): LocalDateTime = if (value is LocalDateTime) value else (value as java.sql.Timestamp).toLocalDateTime()
}

/**
 * 전달하다 멈춘 작업자 A가 늦게 돌아오는 경계를 H2와 MySQL에서 같은 단언으로 확인한다.
 *
 * A는 별도 스레드와 연결에서 실제 경로로 선점한 뒤 채널에서 멈춘다. 대기 행의 다음 시각은 커밋하지 않고 앞당겨 읽으므로
 * 배경 작업자가 끼어들지 않고, 기다릴 필요도 없다.
 */
internal class LateRelayCheck(private val t: NotificationFixture, private val source: DataSource, private val channel: NotificationChannel) {
    private val later get() = t.now().plusSeconds(3600)

    /** 새로 만드는 작업자의 시계. 앱의 시험 시계는 멈춰 있으므로 [dueInTime]에서만 앞으로 보낸다. */
    private var clock: Clock = t.clock

    private fun session(channel: NotificationChannel = this.channel) = RelaySession(source, channel, clock)

    fun fifthAttemptInTime() {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later, attempts = 4) }
        session().process(due(n))
        assertDeliveredOnce(me, n)
    }

    /** [stored]이면 A가 알림을 추가하고 대기 행을 지우기 전에, 아니면 추가하기 전에 멈춘다. */
    fun fifthAttemptAfterFailed(stored: Boolean) {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later, attempts = 4) }
        val failed = whileStalled(due(n), stored) {
            assertThat(t.outboxRow(n.scopeId)).containsEntry("status", "PENDING").containsEntry("attempts", 5).containsEntry("last_error", null)
            assertThat(session().findDue().map { it.id }).doesNotContain(n.id)
            session().process(due(n))
            t.outboxRow(n.scopeId).also {
                assertThat(it).containsEntry("status", "FAILED").containsEntry("attempts", 5).containsEntry("last_error", "INTERRUPTED")
            }
        }
        assertUndelivered(me, n, failed)

        // 운영자가 되돌리면 한 번만 간다.
        t.jdbc.update("update core_notification_outbox set status = 'PENDING', attempts = 0 where id = ?", n.id)
        session().process(due(n))
        assertDeliveredOnce(me, n)
    }

    /** 앞 회차의 A가 돌아와도 다음 회차가 남긴 결과를 바꾸지 않는다. */
    fun earlierAttemptAfterNewerFailure(stored: Boolean) {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later) }
        val broken = object : NotificationChannel {
            override fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations) = throw IllegalStateException("합성 실패")
        }
        val retrying = whileStalled(due(n), stored) {
            session(broken).process(due(n))
            t.outboxRow(n.scopeId).also {
                assertThat(it).containsEntry("status", "PENDING").containsEntry("attempts", 2).containsEntry("last_error", "IllegalStateException")
            }
        }
        assertUndelivered(me, n, retrying)
        session().process(due(n))
        assertDeliveredOnce(me, n)
    }

    fun earlierAttemptAfterTakeover() {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later) }
        whileStalled(due(n), stored = false) {
            session().process(due(n))
            assertDeliveredOnce(me, n)
        }
        assertDeliveredOnce(me, n)
    }

    /**
     * 이전 회차의 A가 멈춘 사이 실패로 끝난 행을 되돌리고, 새 작업자 B가 같은 [attempt]회를 선점한 뒤 A가 돌아온다.
     * A의 결과는 B의 선점을 바꾸지 않고 B가 한 번 전달한다.
     */
    fun lateResultAfterRecovery(attempt: Int, stored: Boolean, failing: Boolean) {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later, attempts = attempt - 1) }
        holding(dueInTime(n), stored, failing) { returnA ->
            val old = nextAttemptAt(n)
            exhaustAndRestore(n)
            failTimes(n, attempt - 1)
            holding(dueInTime(n)) { returnB ->
                val current = t.outboxRow(n.scopeId)
                assertThat(current).containsEntry("status", "PENDING").containsEntry("attempts", attempt)
                assertThat(nextAttemptAt(n)).isAfter(old)
                returnA()
                assertUndelivered(me, n, current)
                returnB()
                assertDeliveredOnce(me, n)
            }
        }
        assertDeliveredOnce(me, n)
    }

    /** 네 번을 쓴 만기 행을 읽고 멈춘 작업자가 복구 뒤의 새 네 번째 선점을 빼앗아 30분 간격을 없애지 않는다. */
    fun staleRetryRowAfterRecovery() {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later, attempts = 3) }
        failTimes(n, 1)
        staleRowAfterRecovery(me, n, attempt = 4)
    }

    /** 다섯 번을 쓴 만기 행을 읽고 멈춘 작업자가 복구 뒤의 새 다섯 번째 시도를 중단된 것으로 판정하지 않는다. */
    fun staleExpiredRowAfterRecovery() {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later, attempts = 4) }
        // 읽으면서 시계를 보낸 뒤에 작업자를 만든다.
        val row = dueInTime(n)
        assertThat(session().claim(row)).isEqualTo(5)
        staleRowAfterRecovery(me, n, attempt = 5)
    }

    private fun staleRowAfterRecovery(me: String, n: NotificationDelivery, attempt: Int) {
        val stale = dueInTime(n)
        assertThat(stale.attempts).isEqualTo(attempt)
        exhaustAndRestore(n)
        failTimes(n, attempt - 1)
        holding(dueInTime(n)) { returnB ->
            val current = t.outboxRow(n.scopeId)
            assertThat(current).containsEntry("status", "PENDING").containsEntry("attempts", attempt)
            assertThat(nextAttemptAt(n)).isAfter(stale.nextAttemptAt)
            session().process(stale)
            assertUndelivered(me, n, current)
            returnB()
        }
        assertDeliveredOnce(me, n)
    }

    /** DB는 마이크로초까지만 저장한다. 더 잘게 재는 시계에서도 저장한 값과 비교한 값이 같아야 한다. */
    fun nanosecondClock() {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later) }
        clock = Clock.fixed(t.now().plusNanos(999), ZoneOffset.UTC)
        failTimes(n, 1) { due(it) }
        assertThat(t.outboxRow(n.scopeId)).containsEntry("status", "PENDING").containsEntry("attempts", 1).containsEntry("last_error", "IllegalStateException")
        session().process(due(n))
        assertDeliveredOnce(me, n)
    }

    /** 배경의 실제 작업자가 복구한 행을 전달한 경우. */
    fun lateResultAfterRecoveredRead() {
        val me = t.login()
        val n = t.delivery(t.uid(me)).also { t.enqueue(it, later, attempts = 4) }
        fun readAt() = t.jdbc.queryForObject("select read_at from core_notification where id = ?", LocalDateTime::class.java, n.id)
        holding(dueInTime(n)) { returnA ->
            exhaust(n)
            restore(n, t.now())
            assertThat(t.sent(n.scopeId)).hasSize(1)
            assertDeliveredOnce(me, n)
            t.call("POST", "/notifications/${n.id}/read", me).expect(204)
            val first = readAt()
            assertThat(first).isNotNull()
            returnA()
            assertThat(t.waiting(n.scopeId)).isZero()
            assertThat(t.delivered(n.scopeId)).isEqualTo(1)
            assertThat(readAt()).isEqualTo(first)
            assertThat(t.call("GET", "/notifications/unread-count", me).expect(200)["count"].asInt()).isZero()
        }
    }

    private fun failTimes(n: NotificationDelivery, times: Int, read: (NotificationDelivery) -> RelaySession.DueRow = ::dueInTime) {
        val broken = object : NotificationChannel {
            override fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations) = throw IllegalStateException("합성 실패")
        }
        repeat(times) {
            val row = read(n)
            session(broken).process(row)
        }
    }

    /** 남은 횟수를 모두 실패로 쓴다. 이미 다섯 번을 쓴 행은 중단으로 끝난다. */
    private fun exhaust(n: NotificationDelivery) {
        failTimes(n, maxOf(1, 5 - t.outboxRow(n.scopeId)["attempts"] as Int))
        assertThat(t.outboxRow(n.scopeId)).containsEntry("status", "FAILED").containsEntry("attempts", 5)
    }

    /** 새 작업자의 시각으로 되돌린다. 멈춰 있는 앱 시계로는 아직 때가 되지 않아 배경 작업자가 끼어들지 않는다. */
    private fun exhaustAndRestore(n: NotificationDelivery) {
        exhaust(n)
        restore(n, clock.instant())
    }

    /** 운영 안내의 복구 SQL과 같다. 시각만 `UTC_TIMESTAMP(6)` 대신 시험 시계로 넣는다. */
    private fun restore(n: NotificationDelivery, at: Instant) = assertThat(
        t.jdbc.update("update core_notification_outbox set status = 'PENDING', attempts = 0, next_attempt_at = ? where status = 'FAILED' and id = ?", t.utc(at), n.id),
    ).isEqualTo(1)

    private fun nextAttemptAt(n: NotificationDelivery): LocalDateTime =
        requireNotNull(t.jdbc.queryForObject("select next_attempt_at from core_notification_outbox where id = ?", LocalDateTime::class.java, n.id))

    /**
     * 때가 된 행을 읽은 결과. 시각을 앞당겨 읽는 트랜잭션은 되돌리므로 다음 시각은 실제로 저장된 값으로 채운다.
     * 실제로 때가 됐을 때 작업자가 읽는 값과 같다.
     */
    private fun due(n: NotificationDelivery): RelaySession.DueRow {
        val stored = nextAttemptAt(n)
        return requireNotNull(
            t.tx.execute {
                it.setRollbackOnly()
                t.pullForward(n.scopeId)
                session().findDue().single { row -> row.id == n.id }
            },
        ).copy(nextAttemptAt = stored)
    }

    /** 저장된 다음 시각이 될 때까지 실제 재시도 간격만큼 시계를 보낸 뒤 읽는다. */
    private fun dueInTime(n: NotificationDelivery): RelaySession.DueRow {
        clock = Clock.fixed(maxOf(clock.instant(), nextAttemptAt(n).toInstant(ZoneOffset.UTC)), ZoneOffset.UTC)
        return due(n)
    }

    /**
     * 작업자가 [row]를 선점하고 채널에서 멈춘 동안 [block]을 실행한다. 넘겨받은 함수를 부르면 작업자를 돌려보내고 끝날 때까지 기다린다.
     * [failing]이면 돌아온 작업자가 전달에 실패한다.
     */
    private fun holding(row: RelaySession.DueRow, stored: Boolean = false, failing: Boolean = false, block: (finish: () -> Unit) -> Unit) {
        val entered = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val stalled = object : NotificationChannel {
            override fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations) {
                if (stored) channel.deliver(notification, jdbc)
                entered.countDown()
                check(resume.await(60, TimeUnit.SECONDS)) { "돌아올 신호를 받지 못했습니다." }
                if (failing) throw UnsupportedOperationException("늦은 합성 실패")
                if (!stored) channel.deliver(notification, jdbc)
            }
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            val session = session(stalled)
            val worker = pool.submit { session.process(row) }
            fun finish() {
                resume.countDown()
                worker.get(20, TimeUnit.SECONDS)
            }
            try {
                check(entered.await(20, TimeUnit.SECONDS)) { "전달을 시작하지 않았습니다." }
                block(::finish)
            } finally {
                resume.countDown()
            }
            finish()
        } finally {
            pool.shutdownNow()
        }
    }

    /** A가 [row]를 선점하고 멈춘 동안 [block]을 실행한 뒤, A를 돌려보내 끝날 때까지 기다린다. */
    private fun <T> whileStalled(row: RelaySession.DueRow, stored: Boolean, block: () -> T): T {
        val entered = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val stalled = object : NotificationChannel {
            override fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations) {
                if (stored) channel.deliver(notification, jdbc)
                entered.countDown()
                check(resume.await(20, TimeUnit.SECONDS)) { "돌아올 신호를 받지 못했습니다." }
                if (!stored) channel.deliver(notification, jdbc)
            }
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            val worker = pool.submit { session(stalled).process(row) }
            val result = try {
                check(entered.await(20, TimeUnit.SECONDS)) { "전달을 시작하지 않았습니다." }
                block()
            } finally {
                resume.countDown()
            }
            worker.get(20, TimeUnit.SECONDS)
            return result
        } finally {
            pool.shutdownNow()
        }
    }

    private fun assertUndelivered(me: String, n: NotificationDelivery, row: Map<String, Any?>) {
        assertThat(t.waiting(n.scopeId)).describedAs("대기 행").isEqualTo(1)
        assertThat(t.outboxRow(n.scopeId)).isEqualTo(row)
        assertReceived(me, n, 0)
    }

    private fun assertDeliveredOnce(me: String, n: NotificationDelivery) {
        assertThat(t.waiting(n.scopeId)).describedAs("대기 행").isZero()
        assertReceived(me, n, 1)
    }

    private fun assertReceived(me: String, n: NotificationDelivery, expected: Int) {
        assertThat(t.count("select count(*) from core_notification where event_key = ? and recipient_id = ?", n.eventKey, n.recipientId)).describedAs("알림").isEqualTo(expected)
        assertThat(t.call("GET", "/notifications", me).expect(200)["items"]).describedAs("받은 목록").hasSize(expected)
        assertThat(t.call("GET", "/notifications/unread-count", me).expect(200)["count"].asInt()).describedAs("안 읽은 수").isEqualTo(expected)
    }
}
