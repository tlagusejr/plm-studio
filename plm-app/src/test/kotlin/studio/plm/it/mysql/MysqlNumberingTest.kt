package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmReply
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 실제 MySQL 8.0 REPEATABLE READ에서 번호의 중복·누락과 교착이 없는지 확인한다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlNumberingTest : MysqlPdmFixture() {
    private val base = "/admin/numbering-rules"
    private lateinit var admin: String

    @BeforeEach
    fun disableOldRules() {
        jdbc.update("update core_numbering_rule set active = false, active_key = null")
        admin = login(SystemRole.ADMIN)
    }

    private fun body(target: String, scopeId: String?, vararg over: Pair<String, Any?>): Map<String, Any?> = mapOf(
        "targetType" to target, "scopeId" to scopeId, "prefix" to "P", "datePattern" to "NONE", "seqDigits" to 4, "startValue" to 1,
        "separator" to "-", "active" to true,
    ) + over

    private fun create(target: String = "PART", vararg over: Pair<String, Any?>): JsonNode =
        call("POST", base, admin, body = body(target, scope.id, *over)).expect(201)

    private fun put(rule: JsonNode, version: Long, vararg over: Pair<String, Any?>): PdmReply =
        call("PUT", "$base/${rule.id}", admin, version, body(rule["targetType"].asText(), scope.id, *over))

    private fun next(target: String = "PART"): PdmReply =
        call("POST", "/numbering/next/$target", scope.editor, body = mapOf("scopeId" to scope.id))

    private fun PdmReply.number(): String = expect(200)["number"].asText()

    private fun nextValue(rule: JsonNode): Int = count("select next_value from core_numbering_sequence where rule_id = ? and period_key = 'ALL'", rule.id)

    /** [THREADS]개 스레드가 같은 순간에 시작한다. */
    private fun <T> together(op: (Int) -> T): List<T> {
        val barrier = CyclicBarrier(THREADS)
        val pool = Executors.newFixedThreadPool(THREADS)
        try {
            return (0 until THREADS).map { i -> pool.submit(Callable { barrier.await(20, TimeUnit.SECONDS); op(i) }) }.map { it.get(60, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
    }

    private fun numbers(range: IntRange) = range.map { "P-" + it.toString().padStart(4, '0') }

    @Test
    fun mysqlNumberingMigrationKeepsOneActiveRulePerTargetAndScope() {
        assertThat(count("select count(*) from flyway_schema_history where version = '202612230028' and success = 1")).isOne()
        create()
        call("POST", base, admin, body = body("PART", scope.id)).expect(409, "DUPLICATE")
        call("POST", base, admin, body = body("PART", null)).expect(201)
        call("POST", base, admin, body = body("PART", null)).expect(409, "DUPLICATE")
        call("POST", base, admin, body = body("PART", scope.id, "active" to false)).expect(201)
    }

    @Test
    fun mysqlNumberingConcurrentFirstAndLaterIssuesHaveNoDuplicateOrGap() {
        val rule = create()
        val version = count("select version from pdm_scope where id = ?", scope.id)
        assertThat(together { next().number() }).containsExactlyInAnyOrderElementsOf(numbers(1..THREADS))
        assertThat(together { next().number() }).containsExactlyInAnyOrderElementsOf(numbers(THREADS + 1..2 * THREADS))
        assertThat(nextValue(rule)).isEqualTo(2 * THREADS + 1)
        assertThat(count("select version from pdm_scope where id = ?", scope.id)).isEqualTo(version)
        assertThat(count("select count(*) from core_audit_log where scope_id = 'NUMBERING' and subject_id = ?", rule.id)).isOne()
    }

    @Test
    fun mysqlNumberingFirstIssuesOfTwoRulesDoNotDeadlock() {
        repeat(5) {
            jdbc.update("update core_numbering_rule set active = false, active_key = null")
            create("PART")
            create("DOCUMENT")
            val replies = together { i -> (if (i % 2 == 0) "PART" else "DOCUMENT").let { it to next(it).number() } }
            for (target in listOf("PART", "DOCUMENT")) {
                assertThat(replies.filter { it.first == target }.map { it.second }).containsExactlyInAnyOrderElementsOf(numbers(1..THREADS / 2))
            }
        }
    }

    @Test
    fun mysqlNumberingConcurrentActiveRulesCommitOnce() {
        val admins = List(THREADS) { login(SystemRole.ADMIN) }
        val created = together { i -> call("POST", base, admins[i], body = body("ECR", scope.id)) }
        assertThat(created.count { it.status == 201 }).isOne()
        created.filter { it.status != 201 }.forEach { it.expect(409, "DUPLICATE") }

        // 서로 다른 비활성 규칙을 함께 켜도 하나만 켜진다.
        val off = List(THREADS) { create("ECO", "active" to false) }
        val activated = together { i -> call("PUT", "$base/${off[i].id}", admins[i], 0, body("ECO", scope.id)) }
        assertThat(activated.count { it.status == 200 }).isOne()
        activated.filter { it.status != 200 }.forEach { it.expect(409, "DUPLICATE") }
        assertThat(count("select count(*) from core_numbering_rule where active_key = ?", "ECO/${scope.id}")).isOne()
        assertThat(count("select count(*) from core_audit_log where scope_id = 'NUMBERING' and action = 'NUMBERING_RULE_REACTIVATED' and subject_id in (select id from core_numbering_rule where scope_id = ?)", scope.id)).isOne()
    }

    @Test
    fun mysqlNumberingIssuesRacingWithDeactivationMatchFinalSequence() {
        val rule = create()
        val replies = together { i -> if (i == 0) put(rule, 0, "active" to false) else next() }
        replies[0].expect(200)
        val issued = replies.drop(1).filter { it.status == 200 }.map { it.number() }
        replies.drop(1).filter { it.status != 200 }.forEach { it.expect(404, "NOT_FOUND") }
        assertThat(issued).containsExactlyInAnyOrderElementsOf(numbers(1..issued.size))
        if (issued.isEmpty()) {
            assertThat(count("select count(*) from core_numbering_sequence where rule_id = ?", rule.id)).isZero()
        } else {
            assertThat(nextValue(rule)).isEqualTo(issued.size + 1)
        }
        next().expect(404, "NOT_FOUND")
    }

    @Test
    fun mysqlNumberingIssuesRacingWithRaisedStartValueNeverRepeat() {
        val rule = create()
        val replies = together { i -> if (i == 0) put(rule, 0, "startValue" to 101) else next() }
        replies[0].expect(200)
        val issued = replies.drop(1).map { it.number().removePrefix("P-").toInt() }.sorted()
        val before = issued.filter { it < 101 }
        val after = issued.filter { it >= 101 }
        assertThat(before).isEqualTo((1..before.size).toList())
        assertThat(after).isEqualTo((101 until 101 + after.size).toList())
        assertThat(nextValue(rule)).isEqualTo(issued.last() + 1)
        assertThat(next().number()).isEqualTo("P-0" + maxOf(101, issued.last() + 1))
    }

    @Test
    fun mysqlNumberingIssueReadsTheSequenceCommittedWhileWaitingForTheRule() {
        val rule = create()
        next().number()
        val pool = Executors.newSingleThreadExecutor()
        try {
            val pending = MysqlLockWait.holdingConnection(dataSource) { holder ->
                holder.prepareStatement("select id from core_numbering_rule where id = ? for update").use {
                    it.setString(1, rule.id)
                    it.executeQuery().use { rows -> check(rows.next()) }
                }
                val mark = sql.mark()
                val waiting = pool.submit(Callable { next() })
                MysqlLockWait.awaitBlocked(waiting) { sql.since(mark).statements.any { it.isForUpdate && it.touches("core_numbering_rule") } }
                holder.prepareStatement("update core_numbering_sequence set next_value = 50 where rule_id = ?").use {
                    it.setString(1, rule.id)
                    it.executeUpdate()
                }
                holder.commit()
                waiting
            }
            assertThat(pending.get(20, TimeUnit.SECONDS).number()).isEqualTo("P-0050")
        } finally {
            pool.shutdownNow()
        }
    }

    private companion object {
        const val THREADS = 10
    }
}
