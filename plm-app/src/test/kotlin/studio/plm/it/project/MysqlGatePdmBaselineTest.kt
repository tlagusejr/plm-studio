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
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.it.mysql.MysqlLockWait
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import java.sql.Connection
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

/** 같은 PDM 범위의 ECO 발행과 게이트 최종 승인을 실제 MySQL 8.0(REPEATABLE READ)에서 겹쳐 실행한다. */
@Tag("mysql")
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@AutoConfigureMockMvc
@ActiveProfiles("test", "mysql")
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class, PauseSwitch::class, EcoReleasePause::class, GateSubmitPause::class)
class MysqlGatePdmBaselineTest : GatePdmTargetFixture() {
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
        events.failGate = null
        pool.shutdownNow()
    }

    /** ECO가 먼저 범위를 잠그고 발행하면, 기다린 최종 승인은 새 발행본을 보고 막힌다. */
    @Test
    fun mysqlApprovalWaitingForEcoSeesTheNewRelease() {
        val part = submittedPart()
        val next = pdm.revise(part)
        val eco = pdm.submitEco(next, from = mapOf(part.id to part.revisionId))
        val pdmVersion = pdm.version

        val blocked = unchanged {
            val pause = PauseSwitch.Pause(next.revisionId).also { switch.pause = it }
            val released = pool.submit(Callable { pdm.approveEco(eco) })
            check(pause.reached.await(20, TimeUnit.SECONDS))
            val approved = approveUntilScopeLock()
            pause.resume.countDown()
            released.get(20, TimeUnit.SECONDS).expect(200)
            approved.get(20, TimeUnit.SECONDS).expect(409)
        }

        assertThat(blocked["code"].asText()).isEqualTo("GATE_BLOCKED")
        assertThat(blocked["violations"].single()["code"].asText()).isEqualTo("HOOK_VIOLATION")
        assertThat(blocked.toString()).doesNotContain(part.id, part.revisionId, next.revisionId, pdm.id)
        assertPending()
        assertThat(pdm.version).describedAs("ECO만 범위 버전을 올린다").isEqualTo(pdmVersion + 1)
    }

    /** 게이트가 먼저 잠그면 기준선은 이전 발행본으로 남고 ECO는 그 뒤에 발행한다. */
    @Test
    fun mysqlEcoWaitingForApprovalReleasesAfterTheBaseline() {
        val part = submittedPart()
        val next = pdm.revise(part)
        val eco = pdm.submitEco(next, from = mapOf(part.id to part.revisionId))

        val pause = PauseSwitch.Pause(gate).also { switch.pause = it }
        val approved = pool.submit(Callable { approve() })
        check(pause.reached.await(20, TimeUnit.SECONDS))
        val released = pool.submit(Callable { pdm.approveEco(eco) })
        Thread.sleep(500)
        assertThat(released.isDone).describedAs("ECO가 범위 잠금에서 기다리는 중").isFalse()
        pause.resume.countDown()

        approved.get(20, TimeUnit.SECONDS).expect(200)
        released.get(20, TimeUnit.SECONDS).expect(200)
        assertThat(pinnedParts()).containsExactly(part.revisionId)
    }

    @Test
    fun mysqlEcoReleaseVersusGateApprovalRace() {
        repeat(5) { round ->
            if (round > 0) newProject()
            val part = submittedPart()
            val eco = pdm.submitEco(pdm.revise(part), from = mapOf(part.id to part.revisionId))

            val (released, approved) = race({ pdm.approveEco(eco) }, { approve() })

            released.expect(200)
            assertThat(approved.status to approved.json.path("code").asText()).describedAs("round $round").isIn(200 to "", 409 to "GATE_BLOCKED")
            if (approved.status == 200) assertThat(pinnedParts()).containsExactly(part.revisionId) else assertPending()
        }
    }

    @Test
    fun mysqlConcurrentFinalApprovalsCreateOneBaseline() {
        val part = submittedPart()
        val pdmVersion = pdm.version
        val audits = audit.list(PmsRefs.scope(id)).size

        val results = race({ approve() }, { approve() })

        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        assertThat(results.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version + 1)
        assertThat(baselines.count(PmsRefs.scope(id))).isEqualTo(1)
        assertThat(pinnedParts()).containsExactly(part.revisionId)
        assertThat(audit.list(PmsRefs.scope(id))).hasSize(audits + 1)
        assertThat(pdm.version).isEqualTo(pdmVersion)
    }

    /** 두 프로젝트의 고정 목록(`target_id` 순)이 같은 두 범위를 반대 순서로 가리켜도 범위를 ID 순으로 잠그므로 교착 없이 모두 통과한다. */
    @Test
    fun mysqlTwoProjectsSharingScopesDoNotDeadlock() {
        val other = newPdmScope().also { it.member(pm, "EDITOR") }
        val (firstScope, secondScope) = listOf(pdm, other).sortedBy { it.id }

        data class PendingApproval(
            val projectId: String,
            val gateId: String,
            val items: List<Item>,
            val sealedScopes: List<String>,
            val run: () -> Reply,
        )

        /** 고정 목록(`target_id` 순)의 범위 순서가 각각 `[firstScope, secondScope]`와 `[secondScope, firstScope]`가 되는 서로 다른 품목 쌍. */
        fun opposingPartPairs(): Pair<List<Item>, List<Item>> {
            var forward: List<Item>? = null
            var reverse: List<Item>? = null
            while (forward == null || reverse == null) {
                val firstPart = firstScope.releasedPart()
                val secondPart = secondScope.releasedPart()
                if (firstPart.id < secondPart.id && forward == null) forward = listOf(firstPart, secondPart)
                else if (secondPart.id < firstPart.id && reverse == null) reverse = listOf(secondPart, firstPart)
            }
            return forward to reverse
        }

        fun prepare(items: List<Item>): PendingApproval {
            newProject()
            items.forEach { assign(it) }
            submit()
            val projectId = id
            val gateId = gate
            val sealedScopes = evidenceOf(approval).map { it["pdm_scope_id"].toString() }
            val url = "/approvals/$approval/approve"
            val expected = version
            return PendingApproval(projectId, gateId, items, sealedScopes) { call("POST", url, qa, expected) }
        }

        val (forwardParts, reverseParts) = opposingPartPairs()

        // 두 번째 범위를 외부 연결이 잡고 있는 동안 선행 승인이 첫 번째 범위 잠금을 쥔 채 두 번째 범위에서 멈추고,
        // 고정 목록(target_id 순)이 반대 범위 순서를 갖는 후행 승인도 같은 ID 순 잠금으로 첫 번째 범위에서 대기하도록 동기화한다.
        listOf(false, true).forEach { reverseFirst ->
            val forward = prepare(forwardParts)
            val reverse = prepare(reverseParts)
            assertThat(forward.sealedScopes).containsExactly(firstScope.id, secondScope.id)
            assertThat(reverse.sealedScopes).containsExactly(secondScope.id, firstScope.id)
            val (leadingTarget, trailingTarget) = if (reverseFirst) reverse to forward else forward to reverse

            val (leadingReply, trailingReply) = MysqlLockWait.holdingConnection(dataSource) { holder ->
                holder.lockScope(secondScope.id)
                val mark = sql.mark()
                fun scopeLockCount() = sql.since(mark).statements.count { it.isForUpdate && it.touches("pdm_scope") }

                val leading = pool.submit(Callable { leadingTarget.run() })
                MysqlLockWait.awaitBlocked(
                    leading,
                    notReachedMessage = "선행 최종 승인이 두 번째 PDM 범위 잠금 대기에 도달하지 않았습니다.",
                    waitingDescription = "선행 최종 승인이 첫 번째 범위를 잠근 채 두 번째 범위 잠금에서 대기 중",
                ) { scopeLockCount() == 1 }

                val trailing = pool.submit(Callable { trailingTarget.run() })
                MysqlLockWait.awaitBlocked(
                    trailing,
                    notReachedMessage = "후행 최종 승인이 PDM 범위 잠금 대기에 도달하지 않았습니다.",
                    waitingDescription = "후행 최종 승인이 첫 번째 PDM 범위 잠금에서 대기 중",
                ) { scopeLockCount() == 2 }

                assertThat(leading.isDone).describedAs("외부 잠금 해제 전까지 선행 승인도 대기 상태여야 합니다.").isFalse()
                holder.rollback()

                leading.get(20, TimeUnit.SECONDS) to trailing.get(20, TimeUnit.SECONDS)
            }

            leadingReply.expect(200)
            trailingReply.expect(200)
            listOf(leadingTarget, trailingTarget).forEach { target ->
                assertThat(pinnedParts(target.projectId, target.gateId))
                    .containsExactlyInAnyOrderElementsOf(target.items.map { it.revisionId })
            }
        }

        repeat(3) {
            val forward = prepare(forwardParts)
            val reverse = prepare(reverseParts)
            assertThat(forward.sealedScopes).containsExactly(firstScope.id, secondScope.id)
            assertThat(reverse.sealedScopes).containsExactly(secondScope.id, firstScope.id)
            race(forward.run, reverse.run).forEach { it.expect(200) }
            listOf(forward, reverse).forEach { target ->
                assertThat(pinnedParts(target.projectId, target.gateId))
                    .containsExactlyInAnyOrderElementsOf(target.items.map { it.revisionId })
            }
        }
    }

    @Test
    fun mysqlParticipantFailureRollsBackEverything() {
        val part = submittedPart()
        val pdmVersion = pdm.version
        events.failGate = gate

        unchanged { approve().expect(500) }

        assertPending()
        assertThat(pdm.version).isEqualTo(pdmVersion)
        events.failGate = null
        approve().expect(200)
        assertThat(pinnedParts()).containsExactly(part.revisionId)
    }

    @Test
    fun mysqlApprovalReportsLockConflictWhenTheScopeStaysLocked() {
        submittedPart()
        MysqlLockWait.holdingConnection(dataSource) { holder ->
            holder.lockScope()
            unchanged { assertThat(approve().expect(409)["code"].asText()).isEqualTo("LOCK_CONFLICT") }
            assertPending()
        }
        approve().expect(200)
    }

    /** 잠금을 기다리는 사이에 PDM 멤버에서 빠진 결재자에게는 막힌 이유의 상세를 주지 않는다. */
    @Test
    fun mysqlApprovalHidesDetailsFromMemberRemovedWhileWaiting() {
        val part = submittedPart()
        pdm.member(qa, "VIEWER")
        pdm.rerelease(part)
        assertThat(approve().expect(409)["violations"].single()["entityId"].asText()).isEqualTo(part.id)

        val blocked = MysqlLockWait.holdingConnection(dataSource) { holder ->
            holder.lockScope()
            val approved = approveUntilScopeLock()
            holder.prepareStatement("delete from pdm_scope_member where scope_id = ? and user_id = ?").use {
                it.setString(1, pdm.id)
                it.setString(2, uid(qa))
                it.executeUpdate()
            }
            holder.commit()
            approved.get(20, TimeUnit.SECONDS).expect(409)
        }

        assertThat(blocked["violations"].single()["code"].asText()).isEqualTo("HOOK_VIOLATION")
        assertThat(blocked.toString()).doesNotContain(part.id)
        assertPending()
    }

    private fun submittedPart(): Item = pdm.releasedPart().also {
        assign(it)
        submit()
    }

    private fun pinnedParts(projectId: String = id, gateId: String = gate): List<String> =
        get("/projects/$projectId/gates/$gateId/baseline")["items"]
            .filter { it["ref"]["module"].asText() == "PDM" }
            .map { it["ref"]["revisionId"].asText() }

    /** 최종 승인을 시작하고 PDM 범위 잠금에서 기다릴 때까지 지켜본다. */
    private fun approveUntilScopeLock(): Future<Reply> {
        val mark = sql.mark()
        val approved = pool.submit(Callable { approve() })
        MysqlLockWait.awaitBlocked(
            approved,
            notReachedMessage = "최종 승인이 PDM 범위 잠금에 도달하지 않았습니다.",
            waitingDescription = "최종 승인이 범위 잠금에서 기다리는 중",
        ) {
            sql.since(mark).statements.any { it.isForUpdate && it.touches("pdm_scope") }
        }
        return approved
    }

    private fun Connection.lockScope(scopeId: String = pdm.id) = prepareStatement("select id from pdm_scope where id = ? for update").use {
        it.setString(1, scopeId)
        it.executeQuery().use { rows -> check(rows.next()) { "pdm_scope 행이 없습니다: $scopeId" } }
    }
}
