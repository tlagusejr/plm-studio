package studio.plm.it.pdm.change

import org.assertj.core.api.Assertions.assertThat
import org.flywaydb.core.Flyway
import org.junit.jupiter.api.Test
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.SingleConnectionDataSource
import java.util.UUID

/** V202612230018이 이미 발행된 ECO의 문서 대상만 지금 번호와 제목으로 고정하는지 이전 버전 데이터로 확인한다. */
class PdmEcoReleasedLabelMigrationTest {
    @Test
    fun `이미 발행된 ECO의 문서 대상만 현재 번호와 제목으로 채운다`() {
        val source = SingleConnectionDataSource(
            "jdbc:h2:mem:label-${UUID.randomUUID()};MODE=MySQL;DATABASE_TO_LOWER=TRUE", "sa", "", true,
        )
        try {
            migrate(source, "202612230017")
            val jdbc = JdbcTemplate(source)
            // 이 마이그레이션이 읽는 행만 넣는다. 사용자·범위·개정은 만들지 않으므로 외래 키 검사를 끈다.
            jdbc.execute("SET REFERENTIAL_INTEGRITY FALSE")
            jdbc.update("insert into pdm_document values ('doc', 'scope', 'DOC-1', '설계 사양서', 'user', 0, now(6), now(6))")
            listOf("released" to "RELEASED", "draft" to "DRAFT", "review" to "IN_REVIEW").forEach { (id, status) ->
                jdbc.update("insert into pdm_eco values (?, 'scope', ?, '변경', '사유', 'user', ?, null, 0, now(6), now(6))", id, id, status)
                jdbc.update("insert into pdm_eco_item values (?, ?, 0, 'DOCUMENT', 'doc', null, 'rev', 0, now(6), now(6))", "$id-doc", id)
            }
            jdbc.update("insert into pdm_eco_item values ('released-part', 'released', 1, 'PART', 'part', null, 'rev', 0, now(6), now(6))")

            migrate(source, "202612230018")

            val labels = jdbc.query("select id, released_number, released_name from pdm_eco_item") { row, _ ->
                row.getString(1) to listOf(row.getString(2), row.getString(3))
            }.toMap()
            assertThat(labels).isEqualTo(
                mapOf(
                    "released-doc" to listOf("DOC-1", "설계 사양서"),
                    "released-part" to listOf(null, null),
                    "draft-doc" to listOf(null, null),
                    "review-doc" to listOf(null, null),
                ),
            )
        } finally {
            source.destroy()
        }
    }

    private fun migrate(source: SingleConnectionDataSource, target: String) {
        Flyway.configure()
            .dataSource(source)
            .locations("classpath:db/migration/core", "classpath:db/migration/pdm")
            .target(target)
            .load()
            .migrate()
    }
}
