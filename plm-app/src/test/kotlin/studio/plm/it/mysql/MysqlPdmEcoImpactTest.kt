package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.dao.DataIntegrityViolationException
import studio.plm.it.pdm.PdmReply

/** ECO 영향 근거의 실제 MySQL 8.0 검증(#15). 64KB를 넘는 저장, 재상신, 동시 상신, 중간 실패의 롤백을 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmEcoImpactTest : MysqlPdmFixture() {
    /** [depth]단으로 쌓은 발행 BOM. 단마다 같은 하위를 두 번 써서 맨 아래 품목의 경로가 단마다 두 배가 된다. */
    private inner class Doubled(depth: Int) {
        val tag = shortId()
        val leaf = part("L-$tag")
        val eco: String

        init {
            val roots = mutableListOf(leaf)
            val boms = mutableListOf<JsonNode>()
            repeat(depth) { level ->
                val root = part("R$level-$tag")
                val below = boms.lastOrNull()?.revisionId
                boms.add(bom(root, line(roots.last(), "1", below), line(roots.last(), "2", below, sortNo = 2)))
                roots.add(root)
            }
            release("ECO-$tag", roots.map { ecoItem("PART", it.id, it.revisionId) } + boms.map { ecoItem("BOM", it.id, it.revisionId) })
            val next = write(scope, "POST", "/parts/${leaf.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
            eco = eco("ECO-N-$tag", ecoItem("PART", leaf.id, next.revisionId) + ("fromRevisionId" to leaf.revisionId))
        }
    }

    @Test
    fun mysqlPdmEcoImpactEvidenceKeepsLargeContentAcrossResubmission() {
        assertThat(jdbc.queryForList("select version from flyway_schema_history where success = 1", String::class.java)).contains("202612230023")
        val made = Doubled(depth = 7)

        val first = submit(made.eco, scope.approver)

        val evidence = evidence(made.eco, first)
        assertThat(evidence["impact"]).isEqualTo(get(scope, "/ecos/${made.eco}/impact")["item"])
        assertThat(evidence["impact"]["items"].single()["usedIn"]).hasSize(128)
        assertThat(evidence["rootPartNames"]).hasSize(7)
        assertThat(count("select octet_length(content) from pdm_eco_impact where approval_id = ?", first)).isGreaterThan(64 * 1024)

        scope.version = call("POST", "/approvals/$first/reject", scope.approver, scope.version, mapOf("comment" to "다시")).expect(200)["projectVersion"].asLong()
        val second = submit(made.eco, scope.approver)
        assertThat(rows(made.eco)).isEqualTo(2)
        assertThat(evidence(made.eco, first)).isEqualTo(evidence)
        assertThat(evidence(made.eco, second)["impact"]).isEqualTo(evidence["impact"])

        // 결재 요청마다 한 건이고, 없는 결재에는 붙일 수 없다.
        listOf("'$first'", "'none'").forEach { approval ->
            assertThatThrownBy {
                jdbc.update("insert into pdm_eco_impact (approval_id, eco_id, format_version, content) values ($approval, ?, 1, '{}')", made.eco)
            }.isInstanceOf(DataIntegrityViolationException::class.java)
        }
    }

    @Test
    fun mysqlPdmEcoImpactConcurrentSubmitSucceedsOnce() {
        val made = Doubled(depth = 2)

        val replies = race({ submitReply(made.eco) }, { submitReply(made.eco) }).sortedBy { it.status }

        replies[0].expect(200)
        replies[1].expect(409, "STALE_VERSION")
        assertThat(rows(made.eco)).isEqualTo(1)
    }

    @Test
    fun mysqlPdmEcoImpactFailureRollsBackTheWholeSubmission() {
        val made = Doubled(depth = 2)
        fun counts() = listOf("pdm_eco_impact", "core_approval_request", "core_approval_step", "core_audit_log").map { count("select count(*) from $it") }
        val before = counts()
        jdbc.execute("alter table pdm_eco_impact add constraint ck_test_reject check (eco_id <> '${made.eco}')")
        try {
            assertThat(submitReply(made.eco).status).isGreaterThanOrEqualTo(400)
        } finally {
            jdbc.execute("alter table pdm_eco_impact drop check ck_test_reject")
        }

        assertThat(counts()).isEqualTo(before)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/ecos/${made.eco}")["item"]["status"].asText()).isEqualTo("DRAFT")
        submitReply(made.eco).expect(200)
    }

    private fun evidence(ecoId: String, approvalId: String): JsonNode = get(scope, "/ecos/$ecoId/approvals/$approvalId/impact")["item"]

    private fun rows(ecoId: String): Int = count("select count(*) from pdm_eco_impact where eco_id = ?", ecoId)

    private fun submitReply(ecoId: String): PdmReply =
        call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, scope.version, approversOf(scope.approver))

    private fun release(number: String, items: List<Map<String, Any?>>) {
        val approvalId = submit(eco(number, *items.toTypedArray()), scope.approver)
        scope.version = approve(approvalId, scope.approver).expect(200)["projectVersion"].asLong()
    }
}
