package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.event.TransactionPhase
import org.springframework.transaction.event.TransactionalEventListener
import studio.plm.PlmStudioApplication
import studio.plm.core.common.Violation
import studio.plm.core.gate.GateContext
import studio.plm.core.gate.GateVerificationHook
import studio.plm.core.revision.RevisionStateChangedEvent
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import java.sql.Connection
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

/** 커밋 직전이나 잠근 직후에 트랜잭션을 세워 두는 자리. */
class PauseSwitch {
    @Volatile var pause: Pause? = null

    class Pause(val key: String) {
        val reached = CountDownLatch(1)
        val resume = CountDownLatch(1)
    }

    fun stopAt(key: String) {
        val current = pause?.takeIf { it.key == key } ?: return
        current.reached.countDown()
        check(current.resume.await(20, TimeUnit.SECONDS)) { "이어 하라는 신호가 없습니다." }
    }
}

/** ECO가 [RevisionStateChangedEvent.revisionId]를 발행하고 커밋하기 직전에 멈춘다. */
class EcoReleasePause(private val switch: PauseSwitch) {
    @TransactionalEventListener(phase = TransactionPhase.BEFORE_COMMIT)
    fun released(event: RevisionStateChangedEvent) = switch.stopAt(event.revisionId)
}

/** 게이트 상신이 PDM 대상을 잠근 뒤 조건을 확인할 때 멈춘다. */
class GateSubmitPause(private val switch: PauseSwitch) : GateVerificationHook {
    override fun verify(context: GateContext): List<Violation> {
        switch.stopAt(context.gateId)
        return emptyList()
    }
}

/** 같은 PDM 범위의 ECO 발행과 게이트 상신을 실제 MySQL 8.0(REPEATABLE READ)에서 겹쳐 실행한다. */
@Tag("mysql")
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@AutoConfigureMockMvc
@ActiveProfiles("test", "mysql")
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class, PauseSwitch::class, EcoReleasePause::class, GateSubmitPause::class)
class MysqlGatePdmTargetTest : GatePdmTargetFixture() {
    @Autowired lateinit var dataSource: DataSource
    @Autowired lateinit var switch: PauseSwitch
    private val pool = Executors.newFixedThreadPool(2)

    @BeforeEach
    fun verifyDatabase() {
        dataSource.connection.use {
            assertThat(it.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(it.catalog).isEqualTo("plm_test")
            assertThat(it.transactionIsolation).isEqualTo(Connection.TRANSACTION_REPEATABLE_READ)
        }
    }

    @AfterEach
    fun release() {
        switch.pause?.resume?.countDown()
        switch.pause = null
        pool.shutdownNow()
    }

    @Test
    fun mysqlSubmitWaitingForEcoSeesTheNewRelease() {
        val part = pdm.releasedPart()
        assign(part)
        prepareEvidence()
        val next = pdm.revise(part)
        val eco = pdm.submitEco(next, from = mapOf(part.id to part.revisionId))
        val pdmVersion = pdm.version

        val blocked = unchanged {
            val pause = PauseSwitch.Pause(next.revisionId).also { switch.pause = it }
            val released = pool.submit(Callable { pdm.approveEco(eco) })
            check(pause.reached.await(20, TimeUnit.SECONDS))
            val submitted = submitUntilScopeLock()
            pause.resume.countDown()
            released.get(20, TimeUnit.SECONDS).expect(200)
            submitted.get(20, TimeUnit.SECONDS).expect(409)
        }

        assertThat(blocked["code"].asText()).isEqualTo("GATE_BLOCKED")
        assertThat(blocked["violations"].single()["code"].asText()).isEqualTo("EVIDENCE_CHANGED")
        assertThat(blocked["violations"].single()["entityId"].asText()).isEqualTo(part.id)
        assertThat(pdm.version).describedAs("ECO만 범위 버전을 올린다").isEqualTo(pdmVersion + 1)
    }

    @Test
    fun mysqlEcoWaitingForSubmitReleasesAfterTheSnapshot() {
        val part = pdm.releasedPart()
        assign(part)
        prepareEvidence()
        val next = pdm.revise(part)
        val eco = pdm.submitEco(next, from = mapOf(part.id to part.revisionId))

        val pause = PauseSwitch.Pause(gate).also { switch.pause = it }
        val submitted = pool.submit(Callable { submitGate() })
        check(pause.reached.await(20, TimeUnit.SECONDS))
        val released = pool.submit(Callable { pdm.approveEco(eco) })
        Thread.sleep(500)
        assertThat(released.isDone).describedAs("ECO가 범위 잠금에서 기다리는 중").isFalse()
        pause.resume.countDown()

        val request = submitted.get(20, TimeUnit.SECONDS).expect(200)["result"]["id"].asText()
        released.get(20, TimeUnit.SECONDS).expect(200)
        assertThat(evidenceOf(request).single()["revision_id"]).isEqualTo(part.revisionId)
    }

    @Test
    fun mysqlEcoReleaseVersusGateSubmitRace() {
        repeat(5) { round ->
            if (round > 0) newProject()
            val part = pdm.releasedPart()
            assign(part)
            prepareEvidence()
            val eco = pdm.submitEco(pdm.revise(part), from = mapOf(part.id to part.revisionId))

            val (released, submitted) = race({ pdm.approveEco(eco) }, { submitGate() })

            released.expect(200)
            assertThat(submitted.status to submitted.json.path("code").asText()).describedAs("round $round").isIn(200 to "", 409 to "GATE_BLOCKED")
            if (submitted.status == 200) assertThat(evidenceOf(submitted.json["result"]["id"].asText()).single()["revision_id"]).isEqualTo(part.revisionId)
            else assertThat(submitted.json["violations"].single()["code"].asText()).isEqualTo("EVIDENCE_CHANGED")
        }
    }

    /** 두 프로젝트가 같은 두 범위를 반대 순서로 지정해도 범위를 ID 순으로 잠그므로 서로 막지 않는다. */
    @Test
    fun mysqlTwoProjectsSharingScopesDoNotDeadlock() {
        val other = newPdmScope().also { it.member(pm, "EDITOR") }
        repeat(3) {
            val parts = listOf(pdm.releasedPart(), other.releasedPart())
            fun prepare(items: List<Item>): () -> Reply {
                newProject()
                items.forEach { assign(it) }
                prepareEvidence()
                val url = "$path/gates/$gate/submit"
                val expected = version
                return { call("POST", url, pm, expected, line()) }
            }
            race(prepare(parts), prepare(parts.reversed())).forEach { it.expect(200) }
        }
    }

    /** 잠금을 기다리는 사이에 상신자가 PDM 멤버에서 빠지면 상신을 거절한다. */
    @Test
    fun mysqlSubmitRechecksMembershipAfterTheScopeLock() {
        assign(pdm.releasedPart())
        prepareEvidence()

        val denied = dataSource.connection.use { holder ->
            holder.autoCommit = false
            try {
                holder.execute("select id from pdm_scope where id = ? for update", pdm.id)
                val submitted = submitUntilScopeLock()
                holder.execute("delete from pdm_scope_member where scope_id = ? and user_id = ?", pdm.id, uid(pm))
                holder.commit()
                submitted.get(20, TimeUnit.SECONDS)
            } finally {
                holder.rollback()
            }
        }

        assertThat(denied.expect(403)["code"].asText()).isEqualTo("FORBIDDEN")
        assertThat(denied.json["violations"]).isEmpty()
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version)
    }

    @Test
    fun mysqlSubmitReportsLockConflictWhenTheScopeStaysLocked() {
        assign(pdm.releasedPart())
        prepareEvidence()
        dataSource.connection.use { holder ->
            holder.autoCommit = false
            try {
                holder.execute("select id from pdm_scope where id = ? for update", pdm.id)
                unchanged { assertThat(submitGate().expect(409)["code"].asText()).isEqualTo("LOCK_CONFLICT") }
            } finally {
                holder.rollback()
            }
        }
        submitGate().expect(200)
    }

    /** 요청 ID의 대소문자를 무시하는 정렬 규칙에서도 대상이 잘못 지정되지 않는다. */
    @Test
    fun mysqlTargetIdsAreCaseSensitive() {
        val part = pdm.releasedPart()
        unchanged {
            tryAssign(Item("PART", part.id.uppercase(), part.revisionId)).expect(404)
            tryAssign(Item("PART", part.id, part.revisionId.uppercase())).expect(404)
        }
        val target = assign(part)["id"].asText()
        unchanged { call("DELETE", "$targetsPath/${target.uppercase()}").expect(404) }
    }

    private fun submitGate(): Reply = call("POST", "$path/gates/$gate/submit", body = line())

    /** 상신을 시작하고 PDM 범위 잠금에서 기다릴 때까지 지켜본다. */
    private fun submitUntilScopeLock(): Future<Reply> {
        val mark = sql.mark()
        val submitted = pool.submit(Callable { submitGate() })
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4)
        while (sql.since(mark).statements.none { it.isForUpdate && it.touches("pdm_scope") }) {
            check(System.nanoTime() < deadline && !submitted.isDone) { "상신이 PDM 범위 잠금에 도달하지 않았습니다." }
            Thread.sleep(20)
        }
        Thread.sleep(300)
        assertThat(submitted.isDone).describedAs("상신이 범위 잠금에서 기다리는 중").isFalse()
        return submitted
    }

    private fun Connection.execute(statement: String, vararg args: String) = prepareStatement(statement).use { query ->
        args.forEachIndexed { index, value -> query.setString(index + 1, value) }
        query.execute()
    }
}
