package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.it.admin.AuditSearchCases
import java.sql.Timestamp
import java.time.Instant
import java.util.UUID
import javax.sql.DataSource

@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlAuditSearchTest(
    @Autowired private val dataSource: DataSource,
    @Autowired private val jdbc: JdbcTemplate,
) : AuditSearchCases() {
    @BeforeEach
    fun checkDatabase() {
        dataSource.connection.use {
            assertThat(it.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(it.catalog).isEqualTo("plm_test")
        }
    }

    @Test
    fun mysqlAuditSearchMigrationAddsOnlyThreeIndexes() {
        val applied = jdbc.queryForObject("select count(*) from flyway_schema_history where version = '202612230027' and success = 1", Int::class.java)
        assertThat(applied).isEqualTo(1)
        val indexes = jdbc.queryForList(
            "select index_name as name, column_name as col from information_schema.statistics " +
                "where table_schema = database() and table_name = 'core_audit_log' order by index_name, seq_in_index",
        ).groupBy({ it["name"] as String }, { it["col"] as String })
        assertThat(indexes).isEqualTo(
            mapOf(
                "PRIMARY" to listOf("id"),
                "ix_core_audit_log_scope" to listOf("scope_module", "scope_id", "occurred_at"),
                "ix_core_audit_log_occurred" to listOf("occurred_at"),
                "ix_core_audit_log_actor" to listOf("actor_id", "occurred_at"),
                "ix_core_audit_log_trace" to listOf("trace_id"),
            ),
        )
    }

    /** ANALYZE TABLE이 커밋하므로 롤백 대신 넣은 행을 직접 지운다. */
    @Test
    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    fun mysqlAuditSearchUsesIndexes() {
        val marker = UUID.randomUUID().toString().take(8)
        try {
            val rows = (0 until 5000).map { i ->
                arrayOf<Any>(UUID.randomUUID().toString(), "$marker-a${i % 50}", marker, "$marker-t$i", Timestamp.from(time.plusSeconds(i.toLong())))
            }
            jdbc.batchUpdate(
                "insert into core_audit_log (id, actor_id, scope_module, scope_id, subject_module, subject_type, subject_id, action, trace_id, occurred_at) " +
                    "values (?, ?, 'PMS', ?, 'PMS', 'TASK', 't', 'TASK_UPDATED', ?, ?)",
                rows,
            )
            jdbc.queryForList("analyze table core_audit_log")

            val trace = "$marker-t7"
            assertThat(keyOf(listOf(trace, trace), "traceId" to trace)).isEqualTo("ix_core_audit_log_trace")

            val actor = "$marker-a7"
            val from = time.plusSeconds(1000)
            val to = time.plusSeconds(2000)
            val period = arrayOf("actorId" to actor, "from" to "$from", "to" to "$to")
            assertThat(keyOf(listOf(actor, actor, utc(from), utc(to)), *period)).isEqualTo("ix_core_audit_log_actor")
        } finally {
            jdbc.update("delete from core_audit_log where scope_id = ?", marker)
        }
    }

    private fun utc(at: Instant) = at.toString().removeSuffix("Z").replace('T', ' ')

    /** 실제 검색이 보낸 SQL을 그대로 EXPLAIN해 고른 인덱스를 돌려준다. */
    private fun keyOf(values: List<Any>, vararg filter: Pair<String, String>): String? {
        val mark = sql.mark()
        assertThat(search(*filter)).isNotEmpty()
        val executed = sql.since(mark).statements.mapNotNull { it.sql }.single { it.contains("core_audit_log") }
        val scope = listOf("CORE", "PMS", "PDM", "CORE", "AUTH", "AUTH_INITIAL_PASSWORD_SET", "AUTH_PASSWORD_RESET")
        val params = scope + values + 200
        assertThat(executed.count { it == '?' }).describedAs(executed).isEqualTo(params.size)
        return jdbc.queryForList("explain $executed", *params.toTypedArray()).single()["key"] as String?
    }
}
