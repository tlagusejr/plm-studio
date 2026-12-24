package studio.plm.it.pdm

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.flywaydb.core.Flyway
import org.junit.jupiter.api.Test
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.SingleConnectionDataSource
import java.util.UUID

/** V202612230020이 기존 범위에 지금까지의 소유자 변경 규칙을 채우고 다른 값은 건드리지 않는지 확인한다. */
class PdmOwnerChangeRuleMigrationTest {
    @Test
    fun `OWN-07 기존 범위는 기본 규칙을 갖고 다른 값은 바뀌지 않는다`() {
        val source = SingleConnectionDataSource(
            "jdbc:h2:mem:rule-${UUID.randomUUID()};MODE=MySQL;DATABASE_TO_LOWER=TRUE", "sa", "", true,
        )
        try {
            migrate(source, "202612230019")
            val jdbc = JdbcTemplate(source)
            // 소유자 사용자는 만들지 않으므로 외래 키 검사를 끈다. CHECK 제약은 그대로 적용된다.
            jdbc.execute("SET REFERENTIAL_INTEGRITY FALSE")
            val insert = "insert into pdm_scope (id, code, name, owner_id, change_seq, version, created_at, updated_at) " +
                "values (?, ?, '기존 범위', 'user', 2, 3, TIMESTAMP '2026-01-02 03:04:05', TIMESTAMP '2026-01-03 04:05:06')"
            jdbc.update(insert, "old", "OLD")
            val before = jdbc.queryForMap("select * from pdm_scope where id = 'old'")

            migrate(source, "202612230020")

            val after = jdbc.queryForMap("select * from pdm_scope where id = 'old'")
            assertThat(after["owner_change_rule"]).isEqualTo("MANAGER_AND_OWNER")
            assertThat(after - "owner_change_rule").isEqualTo(before)

            // 열을 모르는 INSERT는 기본값으로 성공하고, 정해진 두 값 밖은 거절한다.
            jdbc.update(insert, "new", "NEW")
            val rule = "select owner_change_rule from pdm_scope where id = 'new'"
            assertThat(jdbc.queryForObject(rule, String::class.java)).isEqualTo("MANAGER_AND_OWNER")
            jdbc.update("update pdm_scope set owner_change_rule = 'MANAGER_ONLY' where id = 'new'")
            assertThatThrownBy { jdbc.update("update pdm_scope set owner_change_rule = 'OWNER_ONLY' where id = 'new'") }
                .isInstanceOf(DataIntegrityViolationException::class.java)
            assertThat(jdbc.queryForObject(rule, String::class.java)).isEqualTo("MANAGER_ONLY")
        } finally {
            source.destroy()
        }
    }

    private fun migrate(source: SingleConnectionDataSource, target: String) {
        Flyway.configure()
            .dataSource(source)
            .locations("classpath:db/migration/core", "classpath:db/migration/pms", "classpath:db/migration/pdm")
            .target(target)
            .load()
            .migrate()
    }
}
