package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.dao.DataIntegrityViolationException
import studio.plm.it.pdm.PdmReply
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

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

    private data class PendingEbomRelease(val made: Released, val nextEbom: JsonNode, val ecoId: String, val approvalId: String)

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

    /** 원본 EBOM 새 개정(B.1) 발행 승인과 이전 개정(A.1) 기준 MBOM 생성의 동시 실행이 어느 순서에서도 일관되고 원본 A.1 고정을 유지한다. */
    @Test
    fun mysqlPdmMbomCreationDuringSourceEbomReleaseStaysConsistent() {
        // 1) B.1 승인이 먼저 범위를 잠그고, A.1 MBOM 생성이 다음 버전(v+1)으로 범위 잠금에서 대기하면 둘 다 성공한다.
        val bothCommit = prepareNextEbomEco()
        val version1 = scope.version
        val (approvedBoth, createdBoth) = runInOrder(
            lockTable = "pdm_eco",
            lockRowId = bothCommit.ecoId,
            leadingBlocked = { mark -> sql.since(mark).statements.any { it.isForUpdate && it.touches("pdm_eco") } },
            first = { approve(bothCommit.approvalId, scope.approver, version1) },
            second = { create(bothCommit.made, version1 + 1) },
        )
        approvedBoth.expect(200)
        val mbomBoth = createdBoth.expect(201)["result"]
        scope.version = version1 + 2
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertPinnedToA1(mbomBoth, bothCommit)

        // 2) 같은 버전(v)에서 B.1 승인이 선행하면 MBOM 생성은 409 STALE_VERSION으로 실패하고, v+1로 재시도하면 A.1을 고정한다.
        val ecoFirst = prepareNextEbomEco()
        val version2 = scope.version
        val (approvedFirst, conflictMbom) = runInOrder(
            lockTable = "pdm_eco",
            lockRowId = ecoFirst.ecoId,
            leadingBlocked = { mark -> sql.since(mark).statements.any { it.isForUpdate && it.touches("pdm_eco") } },
            first = { approve(ecoFirst.approvalId, scope.approver, version2) },
            second = { create(ecoFirst.made, version2) },
        )
        approvedFirst.expect(200)
        conflictMbom.expect(409, "STALE_VERSION")
        scope.version = version2 + 1
        assertThat(count("select count(*) from pdm_mbom_source where ebom_revision_id = ?", ecoFirst.made.ebom.revisionId)).isZero()
        val retriedMbom = create(ecoFirst.made, scope.version).expect(201)["result"]
        scope.version++
        assertPinnedToA1(retriedMbom, ecoFirst)

        // 3) 같은 버전(v)에서 A.1 MBOM 생성이 선행하면 B.1 승인은 409 STALE_VERSION으로 실패하고, v+1로 승인해도 MBOM은 A.1을 유지한다.
        val mbomFirst = prepareNextEbomEco()
        val version3 = scope.version
        val (createdFirst, conflictEco) = runInOrder(
            lockTable = "pdm_bom_revision",
            lockRowId = mbomFirst.made.ebom.revisionId,
            leadingBlocked = { mark -> sql.since(mark).statements.any { it.isInsert && it.touches("pdm_mbom_source") } },
            first = { create(mbomFirst.made, version3) },
            second = { approve(mbomFirst.approvalId, scope.approver, version3) },
        )
        val createdMbom = createdFirst.expect(201)["result"]
        conflictEco.expect(409, "STALE_VERSION")
        scope.version = version3 + 1
        assertThat(get(scope, "/boms/${mbomFirst.made.ebom.id}")["item"]["revision"]["state"].asText()).isEqualTo("IN_REVIEW")
        approve(mbomFirst.approvalId, scope.approver, scope.version).expect(200)
        scope.version++
        assertPinnedToA1(createdMbom, mbomFirst)
    }

    private fun prepareNextEbomEco(): PendingEbomRelease {
        val made = Released()
        val nextEbom = write(
            scope, "POST", "/boms/${made.ebom.id}/revisions",
            mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to made.root.revisionId), scope.editor, 201,
        )
        val updatedLines = nextEbom["lines"].map { existing ->
            mapOf(
                "lineKey" to existing["lineKey"].asText(),
                "sortNo" to existing["sortNo"].asInt(),
                "childPartId" to existing["childPartId"].asText(),
                "childPartRevisionId" to existing["childPartRevisionId"].asText(),
                "childBomRevisionId" to existing["childBomRevisionId"].textValue(),
                "quantity" to if (existing["childPartId"].asText() == made.leaf.id) "5" else existing["quantity"].asText(),
                "unit" to existing["unit"].asText(),
            )
        }
        write(scope, "PUT", "/boms/${made.ebom.id}", mapOf("rootPartRevisionId" to made.root.revisionId, "lines" to updatedLines), scope.editor)
        val ecoId = eco(
            "ECO-B-${made.tag}",
            mapOf(
                "entityType" to "BOM",
                "entityId" to made.ebom.id,
                "fromRevisionId" to made.ebom.revisionId,
                "toRevisionId" to nextEbom.revisionId,
            ),
        )
        val approvalId = submit(ecoId, scope.approver)
        return PendingEbomRelease(made, nextEbom, ecoId, approvalId)
    }

    private fun assertPinnedToA1(mbom: JsonNode, pending: PendingEbomRelease) {
        val savedEbom = get(scope, "/boms/${pending.made.ebom.id}")["item"]
        assertThat(savedEbom["revision"]["revisionId"].asText()).isEqualTo(pending.nextEbom.revisionId)
        assertThat(savedEbom["revision"]["revisionLabel"].asText()).isEqualTo("B")
        assertThat(savedEbom["revision"]["iteration"].asInt()).isEqualTo(1)
        assertThat(savedEbom["revision"]["state"].asText()).isEqualTo("RELEASED")

        val savedMbom = get(scope, "/boms/${mbom.id}")["item"]
        assertThat(savedMbom["source"]["ebomBomId"].asText()).isEqualTo(pending.made.ebom.id)
        assertThat(savedMbom["source"]["ebomRevisionId"].asText()).isEqualTo(pending.made.ebom.revisionId)
        assertThat(savedMbom["source"]["revisionLabel"].asText()).isEqualTo("A")
        assertThat(savedMbom["source"]["iteration"].asInt()).isEqualTo(1)
        // B.1의 변경 수량(5)이 아니라 A.1의 원본 수량(2)을 복사·고정한다.
        assertThat(savedMbom["lines"].map { it["quantity"].asText() }).containsExactly("123456789012.123456", "2")
        assertThat(savedMbom["lineMappings"].map { it["sourceLineKey"] }).isEqualTo(pending.made.ebom["lines"].map { it["lineKey"] })
        assertThat(
            count(
                "select count(*) from pdm_mbom_source where mbom_revision_id = ? and ebom_revision_id = ?",
                savedMbom.revisionId, pending.made.ebom.revisionId,
            ),
        ).isEqualTo(1)

        val diff = get(scope, "/boms/${mbom.id}/source-diff")["item"]
        assertThat(diff["status"].asText()).isEqualTo("CHANGES")
        assertThat(diff["source"]["ebomRevisionId"].asText()).isEqualTo(pending.made.ebom.revisionId)
        assertThat(diff["target"]["ebomRevisionId"].asText()).isEqualTo(pending.nextEbom.revisionId)
    }

    private fun runInOrder(
        lockTable: String,
        lockRowId: String,
        leadingBlocked: (Long) -> Boolean,
        first: () -> PdmReply,
        second: () -> PdmReply,
    ): Pair<PdmReply, PdmReply> {
        val executor = Executors.newFixedThreadPool(2)
        try {
            return MysqlLockWait.holdingConnection(dataSource) { holder ->
                holder.prepareStatement("select id from $lockTable where id = ? for update").use {
                    it.setString(1, lockRowId)
                    it.executeQuery().use { rows -> check(rows.next()) { "$lockTable 행이 없습니다: $lockRowId" } }
                }
                val mark = sql.mark()
                val leading = executor.submit(Callable { first() })
                MysqlLockWait.awaitBlocked(leading) { leadingBlocked(mark) }
                val trailing = executor.submit(Callable { second() })
                MysqlLockWait.awaitBlocked(trailing) {
                    sql.since(mark).statements.count { it.isForUpdate && it.touches("pdm_scope") } == 2
                }
                assertThat(leading.isDone).isFalse()
                holder.rollback()
                leading.get(20, TimeUnit.SECONDS) to trailing.get(20, TimeUnit.SECONDS)
            }
        } finally {
            executor.shutdownNow()
        }
    }

    private fun create(made: Released, version: Long = scope.version): PdmReply = call(
        "POST", "${scope.path}/boms/mbom", scope.editor, version,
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
