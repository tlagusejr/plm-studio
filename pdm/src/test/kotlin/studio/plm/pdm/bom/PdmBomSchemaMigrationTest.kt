package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.core.io.ClassPathResource
import org.springframework.core.io.FileSystemResource
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.SingleConnectionDataSource
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator
import studio.plm.pdm.PdmJpaTest
import java.io.File
import java.sql.DatabaseMetaData
import java.util.UUID
import javax.sql.DataSource

/** BOM-12: 실제 Flyway 마이그레이션 결과의 A 테이블이 계약 DDL의 열·제약·인덱스를 모두 갖는지 H2 메타데이터로 대조한다. */
@PdmJpaTest
class PdmBomSchemaMigrationTest(@Autowired private val dataSource: DataSource) {
    private val actual = Schema(JdbcTemplate(dataSource))

    @Test
    fun `BOM-12 A의 테이블이 계약 DDL의 열·제약·인덱스를 모두 가진다`() {
        val source = SingleConnectionDataSource(
            "jdbc:h2:mem:contract-${UUID.randomUUID()};MODE=MySQL;DATABASE_TO_LOWER=TRUE",
            "sa",
            "",
            true,
        )
        try {
            ResourceDatabasePopulator(
                ClassPathResource("db/migration/core/V202612220100__core_init.sql"),
                ClassPathResource("db/migration/pdm/V202612230000__pdm_scope.sql"),
                FileSystemResource(File(System.getProperty("plm.repo.root"), "docs/pdm/bom-schema-contract.sql")),
            ).apply { setSqlScriptEncoding("UTF-8") }.execute(source)
            val expected = Schema(JdbcTemplate(source))

            listOf(PART, PART_REVISION, BOM_VIEW, BOM_REVISION, BOM_LINE).forEach { table ->
                val expectedColumns = expected.columns(table)
                assertThat(expectedColumns).isNotEmpty()
                val actualByName = actual.columns(table).associateBy { it.name }
                expectedColumns.forEach { column ->
                    assertThat(actualByName[column.name]).describedAs("$table.${column.name}").isEqualTo(column)
                }
                val actualConstraints = actual.constraints(table)
                expected.constraints(table).forEach { (name, constraint) ->
                    assertThat(actualConstraints[name]).describedAs("$table 제약 $name").isEqualTo(constraint)
                }
            }

            val expectedIndexes = mapOf(
                "ix_pdm_bom_line_child_part" to Index(BOM_LINE, listOf("child_part_id"), unique = false),
                "ix_pdm_bom_line_child_revision" to Index(BOM_LINE, listOf("child_part_revision_id", "bom_revision_id"), unique = false),
                "ix_pdm_bom_line_child_bom" to Index(BOM_LINE, listOf("child_bom_revision_id", "bom_revision_id"), unique = false),
            )
            expectedIndexes.forEach { (name, _) ->
                assertThat(actual.indexes(BOM_LINE)[name]).describedAs("인덱스 $name").isEqualTo(expected.indexes(BOM_LINE)[name])
            }
        } finally {
            source.destroy()
        }
    }

    private data class Column(
        val ordinal: Int,
        val name: String,
        val nullable: Boolean,
        val type: String,
        val length: Long?,
        val precision: Int?,
        val scale: Int?,
    )

    private data class Constraint(
        val type: String,
        val columns: List<String>,
        val referencedTable: String? = null,
        val referencedColumns: List<String> = emptyList(),
    )

    private data class Index(val table: String, val columns: List<String>, val unique: Boolean)

    private class Schema(private val jdbc: JdbcTemplate) {
        fun columns(table: String): List<Column> =
            jdbc.query(
                """
                select ordinal_position, column_name, is_nullable, data_type,
                       character_maximum_length, numeric_precision, numeric_scale
                from information_schema.columns
                where table_schema = 'public' and table_name = ?
                order by ordinal_position
                """.trimIndent(),
                { rs, _ ->
                    Column(
                        ordinal = rs.getInt(1),
                        name = rs.getString(2).lowercase(),
                        nullable = rs.getString(3).equals("YES", ignoreCase = true),
                        type = rs.getString(4),
                        length = rs.getObject(5)?.let { (it as Number).toLong() },
                        precision = rs.getObject(6)?.let { (it as Number).toInt() },
                        scale = rs.getObject(7)?.let { (it as Number).toInt() },
                    )
                },
                table,
            )

        fun constraints(table: String): Map<String, Constraint> {
            val result = linkedMapOf<String, Constraint>()
            val types = jdbc.query(
                "select constraint_name, constraint_type from information_schema.table_constraints where table_schema = 'public' and table_name = ?",
                { rs, _ -> rs.getString(1).lowercase() to rs.getString(2) },
                table,
            ).toMap()
            val columns = jdbc.query(
                """
                select kcu.constraint_name, kcu.column_name
                from information_schema.key_column_usage kcu
                join information_schema.table_constraints tc
                  on tc.constraint_catalog = kcu.constraint_catalog
                 and tc.constraint_schema = kcu.constraint_schema
                 and tc.constraint_name = kcu.constraint_name
                 and tc.table_name = kcu.table_name
                where tc.table_schema = 'public' and tc.table_name = ?
                  and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
                order by kcu.constraint_name, kcu.ordinal_position
                """.trimIndent(),
                { rs, _ -> rs.getString(1).lowercase() to rs.getString(2).lowercase() },
                table,
            ).groupBy({ it.first }, { it.second })
            val foreignKeys = importedKeys(table)
            types.forEach { (name, type) ->
                when (type) {
                    "FOREIGN KEY" -> {
                        val ref = foreignKeys[name].orEmpty()
                        result[name] = Constraint(
                            type = type,
                            columns = columns[name].orEmpty(),
                            referencedTable = ref.firstOrNull()?.second,
                            referencedColumns = ref.map { it.third },
                        )
                    }
                    else -> result[name] = Constraint(type, columns[name].orEmpty())
                }
            }
            return result
        }

        private fun importedKeys(table: String): Map<String, List<Triple<String, String, String>>> {
            val grouped = mutableMapOf<String, MutableList<Triple<String, String, String>>>()
            jdbc.dataSource!!.connection.use { connection ->
                connection.metaData.getImportedKeys(null, "public", table).use { rows ->
                    while (rows.next()) {
                        val name = rows.getString("FK_NAME")?.lowercase() ?: continue
                        grouped.getOrPut(name) { mutableListOf() } += Triple(
                            rows.getString("FKCOLUMN_NAME").lowercase(),
                            rows.getString("PKTABLE_NAME").lowercase(),
                            rows.getString("PKCOLUMN_NAME").lowercase(),
                        )
                    }
                }
            }
            return grouped
        }

        fun indexes(table: String): Map<String, Index> {
            val grouped = mutableMapOf<String, MutableMap<Int, String>>()
            val unique = mutableMapOf<String, Boolean>()
            jdbc.dataSource!!.connection.use { connection ->
                connection.metaData.getIndexInfo(null, "public", table, false, false).use { rows ->
                    while (rows.next()) {
                        val name = rows.getString("INDEX_NAME")?.lowercase() ?: continue
                        val column = rows.getString("COLUMN_NAME")?.lowercase() ?: continue
                        val ordinal = rows.getShort("ORDINAL_POSITION").toInt()
                        grouped.getOrPut(name) { sortedMapOf() }[ordinal] = column
                        unique[name] = !rows.getBoolean("NON_UNIQUE")
                    }
                }
            }
            return grouped.mapValues { (name, columns) -> Index(table, columns.values.toList(), unique[name] ?: false) }
        }
    }

    private companion object {
        const val PART = "pdm_part"
        const val PART_REVISION = "pdm_part_revision"
        const val BOM_VIEW = "pdm_bom_view"
        const val BOM_REVISION = "pdm_bom_revision"
        const val BOM_LINE = "pdm_bom_line"
    }
}
