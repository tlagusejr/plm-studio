package studio.plm.pms.delivery

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.sql.Connection
import java.sql.DriverManager
import java.sql.Types
import java.time.LocalDate

/**
 * W3 Flyway 마이그레이션 검증.
 *
 * 이미 적용된 V202612220202는 수정하지 않고, V202612220203이 pms_ticket.due_date의 NOT NULL만 해제한다.
 * 파일 H2(MySQL 모드)에서 새 버전 직전까지 적용한 뒤 기존 데이터를 넣고 나머지를 적용해 체크섬·검증·
 * 데이터 보존·NULL 저장 가능을 확인한다. 실제 MySQL 8.0 검증은 testMysql 게이트가 담당한다.
 */
class MigrationSqlTest {

    @Test
    fun `새 버전 직전까지 적용한 파일 H2에 티켓을 넣고 203을 적용하면 validate를 통과하고 기존 행과 기한이 보존된다`(@TempDir dir: Path) {
        val url = fileUrl(dir.resolve("staged"))
        val locations = arrayOf("classpath:db/migration/core", "classpath:db/migration/pms")

        val before = flyway(url, target = "202612220202", locations = locations)
        migrate(before)
        DriverManager.getConnection(url, "sa", "").use { connection ->
            assertThat(appliedVersions(connection)).containsExactly(
                "202612220100",
                "202612220200",
                "202612220201",
                "202612220202",
            )
            assertThat(nullable(connection, "pms_ticket", "due_date")).isEqualTo("NO")
            insertLegacyTicket(connection)
        }

        val after = flyway(url, locations = locations)
        migrate(after)
        validate(after)

        DriverManager.getConnection(url, "sa", "").use { connection ->
            assertThat(appliedVersions(connection)).containsExactly(
                "202612220100",
                "202612220200",
                "202612220201",
                "202612220202",
                "202612220203",
                "202612230019",
                "202612230021",
                "202612230024",
                "202612230025",
                "202612230026",
                "202612230027",
                "202612230028",
                "202612230029",
            )
            assertThat(nullable(connection, "pms_ticket", "due_date")).isEqualTo("YES")

            // 기존 행과 기한이 보존된다.
            connection.prepareStatement("select title, due_date from pms_ticket where id = ?").use { ps ->
                ps.setString(1, LEGACY_TICKET_ID)
                ps.executeQuery().use { rs ->
                    assertThat(rs.next()).isTrue()
                    assertThat(rs.getString(1)).isEqualTo("기존 티켓")
                    assertThat(rs.getDate(2).toLocalDate()).isEqualTo(LEGACY_DUE_DATE)
                }
            }

            // 기한이 NULL인 새 티켓을 저장할 수 있다.
            insertTicket(connection, id = "ticket-null-due", title = "기한 없는 티켓", dueDate = null)
            connection.prepareStatement("select due_date from pms_ticket where id = ?").use { ps ->
                ps.setString(1, "ticket-null-due")
                ps.executeQuery().use { rs ->
                    assertThat(rs.next()).isTrue()
                    assertThat(rs.getDate(1)).isNull()
                }
            }
        }
    }

    @Test
    fun `빈 파일 H2 MySQL 모드 DB에 전체 마이그레이션이 적용되고 validate를 통과한다`(@TempDir dir: Path) {
        val url = fileUrl(dir.resolve("empty"))
        val flyway = flyway(url, locations = arrayOf("classpath:db/migration/core", "classpath:db/migration/pms"))
        migrate(flyway)
        validate(flyway)

        DriverManager.getConnection(url, "sa", "").use { connection ->
            assertThat(appliedVersions(connection)).containsExactly(
                "202612220100",
                "202612220200",
                "202612220201",
                "202612220202",
                "202612220203",
                "202612230019",
                "202612230021",
                "202612230024",
                "202612230025",
                "202612230026",
                "202612230027",
                "202612230028",
                "202612230029",
            )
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
                ps.executeQuery().use { rs -> buildList { while (rs.next()) add(rs.getString(1)) } }
            }
            assertThat(indexes).contains(
                "ix_pms_deliverable_gate_required",
                "ix_pms_deliverable_project_gate",
                "ix_pms_ticket_project_status_blocking",
            )
        }
    }

    private fun fileUrl(path: Path): String =
        "jdbc:h2:file:${path.toAbsolutePath().toString().replace('\\', '/')};MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=3000"

    /** 컴파일 클래스패스에 없는 Flyway를 리플렉션으로 실행한다(:pms 테스트는 testRuntimeOnly로 받는다). */
    private fun flyway(url: String, target: String? = null, locations: Array<String>): Any {
        val flywayClass = Class.forName("org.flywaydb.core.Flyway")
        val configClass = Class.forName("org.flywaydb.core.api.configuration.FluentConfiguration")
        var config: Any = flywayClass.getMethod("configure").invoke(null)
        config = configClass.getMethod("dataSource", String::class.java, String::class.java, String::class.java)
            .invoke(config, url, "sa", "")!!
        config = configClass.getMethod("locations", Array<String>::class.java)
            .invoke(config, locations as Any)!!
        if (target != null) {
            config = configClass.getMethod("target", String::class.java).invoke(config, target)!!
        }
        return configClass.getMethod("load").invoke(config)!!
    }

    private fun migrate(flyway: Any) {
        flyway.javaClass.getMethod("migrate").invoke(flyway)
    }

    private fun validate(flyway: Any) {
        val result = flyway.javaClass.getMethod("validateWithResult").invoke(flyway)!!
        val ok = result.javaClass.getField("validationSuccessful").getBoolean(result)
        assertThat(ok).describedAs("Flyway validate").isTrue()
    }

    private fun insertLegacyTicket(connection: Connection) {
        connection.createStatement().use { statement ->
            statement.execute(
                "insert into core_user (id, login, display_name, system_role, active, version, created_at, updated_at) " +
                    "values ('user-legacy', 'legacy', '기존 사용자', 'USER', true, 0, '2026-12-22 00:00:00', '2026-12-22 00:00:00')",
            )
            statement.execute(
                "insert into pms_project (id, code, name, owner_id, start_date, end_date, status, current_seq, change_seq, version, created_at, updated_at) " +
                    "values ('project-legacy', 'LEGACY-1', '기존 프로젝트', 'user-legacy', DATE '2026-12-01', DATE '2027-06-30', " +
                    "'ACTIVE', 1, 0, 0, '2026-12-22 00:00:00', '2026-12-22 00:00:00')",
            )
        }
        insertTicket(connection, id = LEGACY_TICKET_ID, title = "기존 티켓", dueDate = LEGACY_DUE_DATE)
    }

    private fun insertTicket(connection: Connection, id: String, title: String, dueDate: LocalDate?) {
        connection.prepareStatement(
            "insert into pms_ticket (id, project_id, gate_id, kind, title, description, owner_id, severity, " +
                "probability, impact, due_date, blocking, status, version, created_at, updated_at) " +
                "values (?, 'project-legacy', null, 'ISSUE', ?, null, 'user-legacy', 'HIGH', null, null, ?, false, 'OPEN', 0, " +
                "'2026-12-22 00:00:00', '2026-12-22 00:00:00')",
        ).use { ps ->
            ps.setString(1, id)
            ps.setString(2, title)
            if (dueDate == null) ps.setNull(3, Types.DATE) else ps.setDate(3, java.sql.Date.valueOf(dueDate))
            ps.executeUpdate()
        }
    }

    private fun appliedVersions(connection: Connection): List<String> =
        connection.createStatement().use { statement ->
            statement.executeQuery(
                "select \"version\" from \"flyway_schema_history\" where \"success\" = true and \"version\" is not null order by \"installed_rank\"",
            ).use { rs ->
                buildList { while (rs.next()) add(rs.getString(1)) }
            }
        }

    private fun columns(connection: Connection, table: String): List<String> =
        connection.prepareStatement(
            "select column_name from information_schema.columns where table_name = ?",
        ).use { ps ->
            ps.setString(1, table)
            ps.executeQuery().use { rs -> buildList { while (rs.next()) add(rs.getString(1)) } }
        }

    private fun nullable(connection: Connection, table: String, column: String): String =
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

    private companion object {
        const val LEGACY_TICKET_ID = "ticket-legacy"
        val LEGACY_DUE_DATE: LocalDate = LocalDate.of(2027, 1, 5)
    }
}
