package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmReply
import java.sql.Connection
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * 범위별 소유자 변경 규칙의 실제 MySQL 8.0 검증. 서버 강제, 잠금 뒤 읽는 규칙, 규칙 변경과 소유자 변경의 경합을 다룬다.
 *
 * mysql 프로파일은 문서 쓰기가 404이므로 대상은 품목을 쓴다.
 */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmOwnerChangeRuleTest : MysqlPdmFixture() {

    @Test
    fun mysqlPdmOwnerChangeRuleIsEnforced() {
        val target = part("RULE-PART")
        val changed = write(scope, "PUT", "/owner-change-rule", mapOf("rule" to MANAGER_ONLY), scope.manager)
        assertThat(changed["ownerChangeRule"].asText()).isEqualTo(MANAGER_ONLY)

        changeOwner(target.id, scope.editor).expect(403, "FORBIDDEN")
        write(scope, "PUT", "/owners/PART/${target.id}", mapOf("ownerId" to uid(scope.editor2)), scope.manager)

        assertThat(get(scope, "/parts/${target.id}")["item"]["ownerId"].asText()).isEqualTo(uid(scope.editor2))
        assertThat(count("select count(*) from pdm_scope where id = ? and owner_change_rule = ?", scope.id, MANAGER_ONLY)).isEqualTo(1)
        val record = get(scope, "/audit")["items"].single { it["action"].asText() == "PDM_OWNER_CHANGE_RULE_CHANGED" }
        assertThat(record["beforeState"].asText() to record["afterState"].asText()).isEqualTo(DEFAULT to MANAGER_ONLY)
        assertThat(record["subjectRef"]["entityId"].asText()).isEqualTo(scope.id)
    }

    @Test
    fun mysqlPdmOwnerChangeRuleLockTimeoutIsLockConflict() {
        dataSource.connection.use { holder ->
            holder.autoCommit = false
            try {
                holder.execute("select id from pdm_scope where id = ? for update")
                call("PUT", "${scope.path}/owner-change-rule", scope.manager, scope.version, mapOf("rule" to MANAGER_ONLY))
                    .expect(409, "LOCK_CONFLICT")
            } finally {
                holder.rollback()
            }
        }
        assertThat(get(scope)["ownerChangeRule"].asText()).isEqualTo(DEFAULT)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    /** 범위 잠금에서 기다리던 요청은 앞선 커밋의 규칙으로 판정한다. */
    @Test
    fun mysqlPdmOwnerChangeSeesRuleCommittedWhileWaiting() {
        val target = part("WAIT-PART")
        val audits = get(scope, "/audit")["items"]
        val executor = Executors.newSingleThreadExecutor()
        val waited = try {
            dataSource.connection.use { holder ->
                holder.autoCommit = false
                try {
                    holder.execute("update pdm_scope set owner_change_rule = 'MANAGER_ONLY', version = version + 1 where id = ?")
                    val mark = sql.mark()
                    val pending = executor.submit(Callable { changeOwner(target.id, scope.editor) })
                    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
                    while (sql.since(mark).statements.none { it.isForUpdate && it.touches("pdm_scope") }) {
                        check(System.nanoTime() < deadline && !pending.isDone) { "요청이 범위 잠금에 도달하지 않았습니다." }
                        Thread.sleep(20)
                    }
                    Thread.sleep(300)
                    assertThat(pending.isDone).describedAs("범위 잠금에서 기다리는 중").isFalse()
                    holder.commit()
                    pending.get(20, TimeUnit.SECONDS)
                } finally {
                    holder.rollback()
                }
            }
        } finally {
            executor.shutdownNow()
        }

        waited.expect(403, "FORBIDDEN")
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/parts/${target.id}")["item"]["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(get(scope, "/audit")["items"]).isEqualTo(audits)
    }

    @Test
    fun mysqlPdmOwnerChangeAndRuleChangeRace() {
        repeat(5) { round ->
            if (get(scope)["ownerChangeRule"].asText() != DEFAULT) {
                write(scope, "PUT", "/owner-change-rule", mapOf("rule" to DEFAULT), scope.manager)
            }
            val target = part("RACE-$round")
            val version = scope.version

            val (ruled, owned) = race(
                { call("PUT", "${scope.path}/owner-change-rule", scope.manager, version, mapOf("rule" to MANAGER_ONLY)) },
                { changeOwner(target.id, scope.editor, version) },
            )

            val outcome = listOf(ruled, owned).map { it.status to it.json.path("code").asText() }
            val ruleWon = listOf(200 to "", 403 to "FORBIDDEN")
            val ownerWon = listOf(409 to "STALE_VERSION", 200 to "")
            assertThat(outcome).describedAs("round $round").isIn(ruleWon, ownerWon)
            scope.version++
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(get(scope, "/parts/${target.id}")["item"]["ownerId"].asText())
                .isEqualTo(uid(if (outcome == ruleWon) scope.editor else scope.editor2))
        }
    }

    /** 품목 소유자를 editor2에게 넘긴다. */
    private fun changeOwner(partId: String, login: String, version: Long = scope.version): PdmReply =
        call("PUT", "${scope.path}/owners/PART/$partId", login, version, mapOf("ownerId" to uid(scope.editor2)))

    /** 이 범위의 행을 다루는 문장을 실행한다. */
    private fun Connection.execute(statement: String) = prepareStatement(statement).use {
        it.setString(1, scope.id)
        it.execute()
    }

    private companion object {
        const val DEFAULT = "MANAGER_AND_OWNER"
        const val MANAGER_ONLY = "MANAGER_ONLY"
    }
}
