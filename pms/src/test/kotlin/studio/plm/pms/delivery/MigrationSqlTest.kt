package studio.plm.pms.delivery

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.sql.DriverManager
import java.util.UUID

/**
 * W2 미병합 워크트리에서도 W3 Flyway SQL의 H2(MySQL 모드) 문법·열 계약을 검증한다.
 *
 * core 마이그레이션 뒤에 실행하며, FK 부모인 pms_project·pms_gate만 테스트 안에서 최소 스텁으로 만든다.
 * 실제 MySQL 8.0 검증은 통합 커밋의 testMysql 게이트가 담당한다.
 */
class MigrationSqlTest {

    @Test
    fun `H2 MySQL 모드에서 core 뒤에 W3 산출물 티켓 마이그레이션이 적용된다`() {
        val url = "jdbc:h2:mem:w3-${UUID.randomUUID()};MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=3000;DB_CLOSE_DELAY=-1"
        DriverManager.getConnection(url, "sa", "").use { connection ->
            connection.createStatement().use { statement ->
                statement.execute("CREATE TABLE pms_project (id VARCHAR(36) NOT NULL, CONSTRAINT pk_stub_pms_project PRIMARY KEY (id))")
                statement.execute("CREATE TABLE pms_gate (id VARCHAR(36) NOT NULL, CONSTRAINT pk_stub_pms_gate PRIMARY KEY (id))")
                executeScript(statement, read("/db/migration/core/V202612220100__core_init.sql"))
                executeScript(statement, read("/db/migration/pms/V202612220202__pms_delivery_tracker.sql"))
            }

            assertThat(columns(connection, "pms_deliverable")).containsExactlyInAnyOrder(
                "id", "project_id", "gate_id", "title", "owner_id", "required",
                "current_revision_id", "active_request_id", "version", "created_at", "updated_at",
            )
            assertThat(columns(connection, "pms_ticket")).containsExactlyInAnyOrder(
                "id", "project_id", "gate_id", "kind", "title", "description", "owner_id", "severity",
                "probability", "impact", "due_date", "blocking", "status", "version", "created_at", "updated_at",
            )
            assertThat(nullable(connection, "pms_deliverable", "current_revision_id")).isEqualTo("YES")
            assertThat(nullable(connection, "pms_deliverable", "active_request_id")).isEqualTo("YES")
            assertThat(nullable(connection, "pms_ticket", "due_date")).isEqualTo("YES")
            assertThat(nullable(connection, "pms_ticket", "gate_id")).isEqualTo("YES")

            val indexes = connection.prepareStatement(
                "select index_name from information_schema.indexes where table_name in ('pms_deliverable', 'pms_ticket')",
            ).use { ps ->
                ps.executeQuery().use { rs ->
                    buildList { while (rs.next()) add(rs.getString(1)) }
                }
            }
            assertThat(indexes).contains(
                "ix_pms_deliverable_gate_required",
                "ix_pms_deliverable_project_gate",
                "ix_pms_ticket_project_status_blocking",
            )
        }
    }

    private fun executeScript(statement: java.sql.Statement, script: String) {
        script.split(';')
            .map { it.trim() }
            .filter { it.isNotEmpty() && it.lines().any { line -> line.isNotBlank() && !line.trim().startsWith("--") } }
            .forEach { statement.execute(it) }
    }

    private fun read(resource: String): String =
        requireNotNull(javaClass.getResourceAsStream(resource)) { "리소스 없음: $resource" }
            .bufferedReader(Charsets.UTF_8)
            .use { it.readText() }

    private fun columns(connection: java.sql.Connection, table: String): List<String> =
        connection.prepareStatement(
            "select column_name from information_schema.columns where table_name = ?",
        ).use { ps ->
            ps.setString(1, table)
            ps.executeQuery().use { rs -> buildList { while (rs.next()) add(rs.getString(1)) } }
        }

    private fun nullable(connection: java.sql.Connection, table: String, column: String): String =
        connection.prepareStatement(
            "select is_nullable from information_schema.columns where table_name = ? and column_name = ?",
        ).use { ps ->
            ps.setString(1, table)
            ps.setString(2, column)
            ps.executeQuery().use { rs ->
                check(rs.next()) { "컬럼 없음: $table.$column" }
                rs.getString(1)
            }
        }
}
