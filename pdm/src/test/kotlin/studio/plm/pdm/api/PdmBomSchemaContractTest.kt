package studio.plm.pdm.api

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.core.io.ClassPathResource
import org.springframework.core.io.FileSystemResource
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.SingleConnectionDataSource
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator
import java.io.File
import java.util.UUID

/**
 * docs/pdm의 기준 DDL이 실제로 실행되고 설계 불변식을 DB에서 지키는지 확인한다.
 *
 * A의 마이그레이션과 이름이 겹치지 않게 별도 메모리 DB를 쓴다.
 */
class PdmBomSchemaContractTest {
    private val source = SingleConnectionDataSource("jdbc:h2:mem:bom-${UUID.randomUUID()};MODE=MySQL;DATABASE_TO_LOWER=TRUE", "sa", "", true)
    private val jdbc = JdbcTemplate(source)

    @BeforeEach
    fun schema() {
        val docs = File(System.getProperty("plm.repo.root"), "docs/pdm")
        ResourceDatabasePopulator(
            ClassPathResource("db/migration/core/V202612220100__core_init.sql"),
            ClassPathResource("db/migration/pdm/V202612230000__pdm_scope.sql"),
            FileSystemResource(File(docs, "bom-schema-contract.sql")),
        ).apply { setSqlScriptEncoding("UTF-8") }.execute(source)
        insert("core_user", "id" to "u", "login" to "u", "display_name" to "u", "system_role" to "USER", "active" to true)
        insert("pdm_scope", "id" to "s", "code" to "S", "name" to "S", "owner_id" to "u", "change_seq" to 0)
        listOf("p1", "p2", "p3").forEach { part(it) }
    }

    @AfterEach
    fun close() = source.destroy()

    @Test
    fun `공유 하위 조립품을 여러 상위와 여러 라인에서 쓸 수 있다`() {
        bom("b2", "p2")
        bom("b1", "p1")
        line("b1-r", "k1", "p2", bom = "b2-r")
        line("b1-r", "k2", "p2", bom = "b2-r")
        bom("b3", "p3")
        line("b3-r", "k1", "p2", bom = "b2-r")
        assertThat(jdbc.queryForObject("select count(*) from pdm_bom_line where child_bom_revision_id = 'b2-r'", Int::class.java)).isEqualTo(3)
    }

    @Test
    fun `품목과 개정, 하위 BOM의 불일치와 0 이하 수량을 거부한다`() {
        bom("b2", "p2")
        bom("b1", "p1")
        line("b1-r", "k1", "p2")
        rejected { line("b1-r", "k1", "p3") } // 계보 키 중복
        rejected { line("b1-r", "k2", "p2", revision = "p3-r") } // 다른 품목의 개정
        rejected { line("b1-r", "k3", "p3", bom = "b2-r") } // 하위 BOM의 루트 불일치
        rejected { line("b1-r", "k4", "p2", quantity = "0") }
        rejected { line("b1-r", "k5", "p2", quantity = "-1") }
        rejected { bom("b9", "p1") } // 같은 루트·용도의 뷰
        rejected { insert("pdm_part", "id" to "dup", "scope_id" to "s", "number" to "P1", "owner_id" to "u") }
        assertThat(jdbc.queryForObject("select count(*) from pdm_bom_line", Int::class.java)).isEqualTo(1)
    }

    @Test
    fun `MBOM은 기존 테이블을 바꾸지 않고 별도 뷰와 원본 개정, 행 대응으로 확장된다`() {
        bom("e1", "p1")
        line("e1-r", "k1", "p2")
        line("e1-r", "k2", "p3")
        ResourceDatabasePopulator(FileSystemResource(File(System.getProperty("plm.repo.root"), "docs/pdm/bom-mbom-extension.sql")))
            .apply { setSqlScriptEncoding("UTF-8") }.execute(source)
        bom("m1", "p1", usage = "MBOM")
        line("m1-r", "m-k1", "p2")
        jdbc.update("insert into pdm_mbom_source values ('m1-r', 'e1-r')")
        jdbc.update("insert into pdm_mbom_line_map values ('m1-r', 'm-k1', 'e1-r', 'k1')")
        jdbc.update("insert into pdm_mbom_line_map values ('m1-r', 'm-k1', 'e1-r', 'k2')")
        rejected { jdbc.update("insert into pdm_mbom_line_map values ('m1-r', 'm-k1', 'e1-r', 'none')") }
        rejected { jdbc.update("insert into pdm_mbom_line_map values ('m1-r', 'm-k1', 'm1-r', 'm-k1')") }
        assertThat(jdbc.queryForList("select usage_code from pdm_bom_view where root_part_id = 'p1'", String::class.java)).containsExactlyInAnyOrder("EBOM", "MBOM")
    }

    private fun part(id: String) {
        insert("pdm_part", "id" to id, "scope_id" to "s", "number" to id.uppercase(), "owner_id" to "u")
        coreRevision("$id-r", "PART", id)
        insert("pdm_part_revision", "id" to "$id-r", "part_id" to id, "name" to id, "unit" to "EA")
    }

    private fun bom(id: String, root: String, usage: String = "EBOM") {
        insert("pdm_bom_view", "id" to id, "scope_id" to "s", "root_part_id" to root, "usage_code" to usage, "owner_id" to "u")
        coreRevision("$id-r", "BOM", id)
        insert("pdm_bom_revision", "id" to "$id-r", "bom_id" to id, "root_part_id" to root, "root_part_revision_id" to "$root-r")
    }

    private fun line(rev: String, key: String, child: String, revision: String = "$child-r", bom: String? = null, quantity: String = "1.5") = insert(
        "pdm_bom_line", "id" to UUID.randomUUID().toString(), "bom_revision_id" to rev, "line_key" to key, "sort_no" to 1, "child_part_id" to child,
        "child_part_revision_id" to revision, "child_bom_revision_id" to bom, "quantity" to quantity.toBigDecimal(), "unit" to "EA",
    )

    private fun coreRevision(id: String, type: String, owner: String) = insert(
        "core_revision", "id" to id, "owner_module" to "PDM", "owner_type" to type, "owner_id" to owner, "revision_label" to "A",
        "iteration" to 1, "sequence_no" to 1, "lifecycle_state" to "IN_WORK", "created_by" to "u",
    )

    private fun insert(table: String, vararg values: Pair<String, Any?>) {
        val all = values.toList() + listOf("version" to 0, "created_at" to "2026-12-23 00:00:00", "updated_at" to "2026-12-23 00:00:00")
        jdbc.update("insert into $table (${all.joinToString { it.first }}) values (${all.joinToString { "?" }})", *all.map { it.second }.toTypedArray())
    }

    private fun rejected(block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOf(org.springframework.dao.DataIntegrityViolationException::class.java)
    }
}
