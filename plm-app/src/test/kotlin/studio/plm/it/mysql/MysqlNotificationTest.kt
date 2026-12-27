package studio.plm.it.mysql

import com.zaxxer.hikari.HikariDataSource
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.jdbc.core.JdbcOperations
import studio.plm.app.notification.RelaySession
import studio.plm.core.notification.InAppNotificationChannel
import studio.plm.core.notification.NotificationChannel
import studio.plm.core.notification.NotificationDelivery
import studio.plm.it.notification.LateRelayCheck
import studio.plm.it.notification.NotificationFixture
import java.sql.DriverManager
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

/** 알림 적재와 전달을 실제 MySQL 8.0의 잠금·풀·시간 저장으로 확인한다. 배경 작업자를 켜 둔 채 실행한다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
@ExtendWith(OutputCaptureExtension::class)
class MysqlNotificationTest : NotificationFixture() {
    @Autowired lateinit var dataSource: DataSource
    @Autowired lateinit var channel: InAppNotificationChannel

    private val later get() = now().plusSeconds(3600)

    @BeforeEach
    fun requireDedicatedMysql() {
        dataSource.connection.use {
            assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(it.catalog).isEqualTo("plm_test")
        }
    }

    @Test
    fun mysqlThirtyConcurrentSubmitsNeverWaitForNotificationConnections(output: CapturedOutput) {
        assertThat(dataSource.unwrap(HikariDataSource::class.java).maximumPoolSize).isLessThan(SUBMITS)
        val submits = prepareSubmits()
        val approvals = submitAll(submits)
        assertThat(submits.map { (p, _) -> sent(p.id).single().eventKey }).isEqualTo(approvals.map { "$it/1/APPROVAL_REQUESTED" })
        assertThat(output.all).doesNotContain("Connection is not available")
    }

    @Test
    fun mysqlSubmitsSucceedWhileNotificationStorageIsBlocked(output: CapturedOutput) {
        val submits = prepareSubmits()
        val business = dataSource.unwrap(HikariDataSource::class.java)
        // 업무용 풀을 줄이지 않도록 따로 연 연결로 알림 표 전체의 추가를 막는다.
        val approvals = DriverManager.getConnection(business.jdbcUrl, business.username, business.password).use { blocker ->
            blocker.autoCommit = false
            blocker.createStatement().use { it.executeQuery("select id from core_notification for update").close() }
            try {
                submitAll(submits).also {
                    submits.forEach { (p, _) ->
                        assertThat(waiting(p.id)).isEqualTo(1)
                        assertThat(delivered(p.id)).isZero()
                    }
                }
            } finally {
                blocker.rollback()
            }
        }
        // 막힌 동안 잠금 대기가 초과된 행은 다음 시각을 당겨 다시 시도하게 한다.
        submits.forEach { (p, _) -> pullForward(p.id) }
        assertThat(submits.map { (p, _) -> sent(p.id).single().eventKey }).isEqualTo(approvals.map { "$it/1/APPROVAL_REQUESTED" })
        assertThat(output.all).doesNotContain("Connection is not available")
    }

    @Test
    fun mysqlRolledBackSubmitLeavesNoOutboxRow() {
        val p = newProject()
        val url = submittable(p)
        tx.executeWithoutResult {
            write(p, "POST", url, line(p.qa))
            assertThat(waiting(p.id)).isEqualTo(1)
            it.setRollbackOnly()
        }
        assertThat(waiting(p.id)).isZero()
        assertThat(count("select count(*) from core_approval_request where scope_id = ?", p.id)).isZero()
        p.version--
        // 같은 상신을 다시 하면 한 건만 간다.
        write(p, "POST", url, line(p.qa))
        assertThat(sent(p.id)).hasSize(1)
    }

    @Test
    fun mysqlFailedDeliveryStaysQueuedAndIsDeliveredOnceAfterRecovery() {
        val p = newProject()
        val url = submittable(p)
        rejecting(p.id) { allow ->
            val approval = write(p, "POST", url, line(p.qa))["id"].asText()
            await("첫 실패") { outboxRow(p.id)["last_error"] != null }
            assertThat(outboxRow(p.id)).containsEntry("status", "PENDING")
            assertThat(delivered(p.id)).isZero()
            allow()
            pullForward(p.id)
            assertThat(sent(p.id).map { it.eventKey }).containsExactly("$approval/1/APPROVAL_REQUESTED")
        }
    }

    @Test
    fun mysqlConcurrentWorkersDeliverOnce() {
        val recipient = uid(login())
        val scopeId = UUID.randomUUID().toString()
        repeat(20) { round ->
            // 같은 대기 행을 두 작업자가 잡는 경우와, 같은 사건이 두 행으로 들어온 경우.
            val row = RelaySession.DueRow(delivery(recipient, scopeId), 0)
            val copy = RelaySession.DueRow(delivery(recipient, scopeId, row.notification.eventKey), 0)
            listOf(row, copy).forEach { enqueue(it.notification, later) }
            race({ session().process(row); session().process(copy) }, { session().process(copy); session().process(row) })
            assertThat(waiting(scopeId)).describedAs("round $round").isZero()
            assertThat(delivered(scopeId)).describedAs("round $round").isEqualTo(round + 1)
        }
    }

    @Test
    fun mysqlSlowWorkerDoesNotDeliverAgainAfterTakeover() {
        val n = delivery(uid(login()))
        enqueue(n, later)
        val slow = object : NotificationChannel {
            override fun deliver(notification: NotificationDelivery, jdbc: JdbcOperations) {
                session().process(RelaySession.DueRow(n, 1))
                channel.deliver(notification, jdbc)
            }
        }
        session(slow).process(RelaySession.DueRow(n, 0))
        assertThat(delivered(n.scopeId)).isEqualTo(1)
        assertThat(waiting(n.scopeId)).isZero()
    }

    @Test
    fun mysqlReadOneAndReadAllDoNotDeadlock() {
        val me = login()
        repeat(5) {
            val scopeId = UUID.randomUUID().toString()
            val ids = List(40) { delivery(uid(me), scopeId).also(::enqueue).id }
            await("전달") { delivered(scopeId) == ids.size }
            val statuses = race(
                { ids.sortedDescending().map { call("POST", "/notifications/$it/read", me).status } },
                { List(10) { call("POST", "/notifications/read-all", me).status } },
            ).flatten()
            assertThat(statuses).containsOnly(204)
            assertThat(call("GET", "/notifications/unread-count", me).expect(200)["count"].asInt()).isZero()
        }
    }

    @Test
    fun mysqlStoresEventTimeInUtcAndListsOnlyOwnNotifications() {
        val me = login()
        val stranger = login()
        val n = delivery(uid(me)).copy(createdAt = Instant.parse("2026-12-21T15:30:00.123456Z"))
        enqueue(n)
        await("전달") { delivered(n.scopeId) == 1 }
        assertThat(jdbc.queryForObject("select date_format(created_at, '%Y-%m-%d %H:%i:%s.%f') from core_notification where id = ?", String::class.java, n.id))
            .isEqualTo("2026-12-21 15:30:00.123456")
        val item = call("GET", "/notifications", me).expect(200)["items"].single()
        assertThat(Instant.parse(item["createdAt"].asText())).isEqualTo(n.createdAt)
        assertThat(call("GET", "/notifications", stranger).expect(200)["items"]).isEmpty()
        // MySQL의 대소문자를 가리지 않는 비교로도 다른 표기의 ID를 받아들이지 않는다.
        val upper = n.id.uppercase()
        if (upper != n.id) call("POST", "/notifications/$upper/read", me).expect(404, "NOT_FOUND")
        call("POST", "/notifications/${n.id}/read", stranger).expect(404, "NOT_FOUND")
    }

    @Test
    fun mysqlFifthAttemptInTimeDeliversOnce() = late().fifthAttemptInTime()

    @Test
    fun mysqlFifthWorkerStalledBeforeInsertKeepsFailedRow() = late().fifthAttemptAfterFailed(stored = false)

    @Test
    fun mysqlFifthWorkerStalledAfterInsertKeepsFailedRow() = late().fifthAttemptAfterFailed(stored = true)

    @Test
    fun mysqlEarlierWorkerStalledBeforeInsertKeepsNewerResult() = late().earlierAttemptAfterNewerFailure(stored = false)

    @Test
    fun mysqlEarlierWorkerStalledAfterInsertKeepsNewerResult() = late().earlierAttemptAfterNewerFailure(stored = true)

    @Test
    fun mysqlEarlierWorkerReturningAfterTakeoverDeliversOnce() = late().earlierAttemptAfterTakeover()

    @Test
    fun mysqlOldErrorDoesNotOverwriteRecoveredFirstClaim() = late().lateResultAfterRecovery(attempt = 1, stored = false, failing = true)

    @Test
    fun mysqlOldErrorDoesNotFailRecoveredFifthClaim() = late().lateResultAfterRecovery(attempt = 5, stored = false, failing = true)

    @Test
    fun mysqlOldWorkerStalledBeforeInsertDoesNotDeleteRecoveredFifthClaim() = late().lateResultAfterRecovery(attempt = 5, stored = false, failing = false)

    @Test
    fun mysqlOldWorkerStalledAfterInsertDoesNotDeleteRecoveredFifthClaim() = late().lateResultAfterRecovery(attempt = 5, stored = true, failing = false)

    @Test
    fun mysqlStaleRetryRowDoesNotTakeRecoveredFourthClaimEarly() = late().staleRetryRowAfterRecovery()

    @Test
    fun mysqlStaleExpiredRowDoesNotInterruptRecoveredFifthClaim() = late().staleExpiredRowAfterRecovery()

    @Test
    fun mysqlOldWorkerReturningAfterRecoveredReadKeepsReadTime() = late().lateResultAfterRecoveredRead()

    @Test
    fun mysqlNanosecondClockStillMatchesStoredClaim() = late().nanosecondClock()

    private fun late() = LateRelayCheck(this, dataSource, channel)

    private fun session(channel: NotificationChannel = this.channel) = RelaySession(dataSource, channel, clock)

    /** 서로 다른 프로젝트의 상신을 준비한다. 결재자는 모두 같다. */
    private fun prepareSubmits(): List<Pair<Project, String>> {
        val approver = login()
        return List(SUBMITS) { newProject(qa = approver).let { it to submittable(it) } }
    }

    private fun submitAll(submits: List<Pair<Project, String>>): List<String> {
        val barrier = CyclicBarrier(submits.size)
        val pool = Executors.newFixedThreadPool(submits.size)
        try {
            val replies = submits.map { (p, url) ->
                pool.submit(Callable { barrier.await(30, TimeUnit.SECONDS); call("POST", url, p.pm, p.version, line(p.qa)) })
            }.map { it.get(60, TimeUnit.SECONDS) }
            assertThat(replies.map { it.status }).containsOnly(200)
            return replies.map { it.json["result"]["id"].asText() }
        } finally {
            pool.shutdownNow()
        }
    }

    companion object {
        private const val SUBMITS = 30
    }
}
