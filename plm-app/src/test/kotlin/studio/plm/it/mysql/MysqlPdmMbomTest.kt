package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.dao.DataIntegrityViolationException
import studio.plm.it.pdm.PdmReply

/** MBOM 생성의 실제 MySQL 8.0 검증. 마이그레이션 제약, DECIMAL 수량 복사, 동시 생성, 중간 실패의 롤백을 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmMbomTest : MysqlPdmFixture() {
    private inner class Released {
        val tag = shortId()
        val root = part("MR-$tag")
        val assembly = part("MA-$tag")
        val leaf = part("ML-$tag")
        val assemblyBom = bom(assembly, line(leaf, "0.000003"))
        val ebom = bom(root, line(assembly, "123456789012.123456", assemblyBom.revisionId), line(leaf, "2", sortNo = 2))

        init {
            val parts = listOf(root, assembly, leaf).map { ecoItem("PART", it.id, it.revisionId) }
            release("ECO-$tag", parts + listOf(assemblyBom, ebom).map { ecoItem("BOM", it.id, it.revisionId) })
        }
    }

    @Test
    fun mysqlPdmMbomCreationPinsSourceAndMapsEveryLine() {
        assertThat(jdbc.queryForList("select version from flyway_schema_history where success = 1", String::class.java)).contains("202612230022")
        val made = Released()

        val created = create(made).expect(201)
        assertThat(created["scopeVersion"].asLong()).isEqualTo(++scope.version)
        val mbom = created["result"]

        assertThat(mbom).isEqualTo(get(scope, "/boms/${mbom.id}")["item"])
        assertThat(mbom["source"]["ebomRevisionId"].asText()).isEqualTo(made.ebom.revisionId)
        assertThat(mbom["lines"].map { it["quantity"].asText() }).containsExactly("123456789012.123456", "2")
        assertThat(mbom["lines"][0]["childBomRevisionId"].asText()).isEqualTo(made.assemblyBom.revisionId)
        assertThat(mbom["lineMappings"].map { it["sourceLineKey"] }).isEqualTo(made.ebom["lines"].map { it["lineKey"] })
        assertThat(mbom["quantityComparisons"].map { it["state"].asText() to it["mbomTotal"].asText() })
            .containsExactly("EQUAL" to "123456789012.123456", "EQUAL" to "2")
        assertThat(get(scope, "/parts/${made.leaf.id}/where-used?usage=MBOM")["items"]).hasSize(2)
        assertThat(get(scope, "/parts/${made.leaf.id}/where-used")["items"]).hasSize(2)

        // 원본에 없는 행이나 원본이 아닌 개정으로 대응을 바꿀 수 없고, 대응이 있는 행은 지울 수 없다.
        listOf(
            "update pdm_mbom_line_map set ebom_line_key = 'none' where mbom_revision_id = ?",
            "update pdm_mbom_line_map set ebom_revision_id = mbom_revision_id where mbom_revision_id = ?",
            "delete from pdm_bom_line where bom_revision_id = ?",
        ).forEach { sql ->
            assertThatThrownBy { jdbc.update(sql, mbom.revisionId) }.describedAs(sql).isInstanceOf(DataIntegrityViolationException::class.java)
        }

        release("ECO-M-${made.tag}", listOf(ecoItem("BOM", mbom.id, mbom.revisionId)))
        assertThat(get(scope, "/boms/${mbom.id}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
    }

    @Test
    fun mysqlPdmMbomConcurrentCreationSucceedsOnce() {
        val made = Released()
        val before = rows()

        val replies = race({ create(made) }, { create(made) }).sortedBy { it.status }

        replies[0].expect(201)
        replies[1].expect(409, "STALE_VERSION")
        assertThat(rows()).isEqualTo(before.zip(listOf(1, 1, 2, 1, 2, 1)) { count, added -> count + added })
        scope.version++
        create(made).expect(409, "DUPLICATE")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    @Test
    fun mysqlPdmMbomFailureAtLastInsertRollsBackEverything() {
        val made = Released()
        val before = rows()
        val audits = count("select count(*) from core_audit_log")
        jdbc.execute("alter table pdm_mbom_line_map add constraint ck_test_reject check (ebom_revision_id <> '${made.ebom.revisionId}')")
        try {
            assertThat(create(made).status).isGreaterThanOrEqualTo(400)
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop check ck_test_reject")
        }

        assertThat(rows()).isEqualTo(before)
        assertThat(count("select count(*) from core_audit_log")).isEqualTo(audits)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        create(made).expect(201)
    }

    private fun create(made: Released): PdmReply = call(
        "POST", "${scope.path}/boms/mbom", scope.editor, scope.version,
        mapOf("sourceBomId" to made.ebom.id, "sourceRevisionId" to made.ebom.revisionId),
    )

    private fun release(number: String, items: List<Map<String, Any?>>) {
        val approvalId = submit(eco(number, *items.toTypedArray()), scope.approver)
        scope.version = approve(approvalId, scope.approver).expect(200)["projectVersion"].asLong()
    }

    private fun rows(): List<Int> =
        listOf("pdm_bom_view", "pdm_bom_revision", "pdm_bom_line", "pdm_mbom_source", "pdm_mbom_line_map", "core_revision")
            .map { count("select count(*) from $it") }
}
