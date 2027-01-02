package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmReply

/** MBOM 라인과 대응 저장의 실제 MySQL 8.0 검증. FK 순서, 동시 저장, 원본 새 개정 발행과 MBOM 생성의 경합, 중간 실패의 롤백을 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmMbomLineMapTest : MysqlPdmFixture() {
    private inner class Released {
        val tag = shortId()
        val root = part("LR-$tag")
        val leaf = part("LL-$tag")
        val ebom = bom(root, line(leaf, "9"), line(leaf, "2", sortNo = 2), line(leaf, "3", sortNo = 3))
        val source = keys(ebom)

        init {
            val parts = listOf(root, leaf).map { ecoItem("PART", it.id, it.revisionId) }
            release(submit(eco("ECO-$tag", *parts.toTypedArray(), ecoItem("BOM", ebom.id, ebom.revisionId)), scope.approver)).expect(200)
        }

        /** 원본 1행을 둘로 나누고 2행을 하나로 합친다. 마지막 행과 그 대응은 지운다. */
        fun edited(mbom: JsonNode): Map<String, Any?> {
            val key = keys(mbom)
            return mapOf(
                "rootPartRevisionId" to root.revisionId,
                "lines" to listOf(
                    line(leaf, "4") + ("lineKey" to key[0]), line(leaf, "5", sortNo = 2) + ("clientLineId" to "new"),
                    line(leaf, "5", sortNo = 3) + ("lineKey" to key[1]),
                ),
                "mappings" to listOf(
                    mapOf("targetLineKey" to key[0], "sourceLineKey" to source[0]), mapOf("clientLineId" to "new", "sourceLineKey" to source[0]),
                    mapOf("targetLineKey" to key[1], "sourceLineKey" to source[1]), mapOf("targetLineKey" to key[1], "sourceLineKey" to source[2]),
                ),
            )
        }
    }

    @Test
    fun mysqlPdmMbomLineMapSplitsMergesAndCopiesToNextIteration() {
        val made = Released()
        val mbom = created(made)

        val saved = write(scope, "PUT", "/boms/${mbom.id}/mbom", made.edited(mbom), scope.editor)

        val bom = saved["bom"]
        val key = keys(bom)
        assertThat(saved["createdLines"].map { it["clientLineId"].asText() to it["lineKey"].asText() }).containsExactly("new" to key[1])
        assertThat(links(bom)).containsExactly(key[0] to made.source[0], key[1] to made.source[0], key[2] to made.source[1], key[2] to made.source[2])
        assertThat(bom["quantityComparisons"].map { it["state"].asText() to it["mbomTotal"].asText() }).containsExactly("EQUAL" to "9", "EQUAL" to "5")

        val next = write(
            scope, "POST", "/boms/${mbom.id}/revisions", mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to made.root.revisionId), scope.editor, 201,
        )
        assertThat(next["source"]).isEqualTo(mbom["source"])
        assertThat(links(next)).isEqualTo(links(bom))
        write(scope, "PUT", "/boms/${mbom.id}/mbom", mapOf("rootPartRevisionId" to made.root.revisionId, "lines" to emptyList<Any>(), "mappings" to emptyList<Any>()), scope.editor)
        assertThat(links(get(scope, "/boms/${mbom.id}?revisionId=${mbom.revisionId}")["item"])).isEqualTo(links(bom))
    }

    @Test
    fun mysqlPdmMbomLineMapConcurrentSaveSucceedsOnce() {
        val made = Released()
        val mbom = created(made)

        val replies = race({ put(made, mbom) }, { put(made, mbom) }).sortedBy { it.status }

        replies[0].expect(200)
        replies[1].expect(409, "STALE_VERSION")
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/boms/${mbom.id}")["item"]).isEqualTo(replies[0].json["result"]["bom"])
        assertThat(count("select count(*) from pdm_mbom_line_map where mbom_revision_id = ?", mbom.revisionId)).isEqualTo(4)
    }

    /** 어느 쪽이 먼저든 늦은 쪽은 409이고, 새 버전으로 다시 보내면 성공한다. 순서가 갈리도록 여러 번 겨룬다. */
    @Test
    fun mysqlPdmMbomCreationRacesWithReleaseOfNextSourceRevision() {
        repeat(6) {
            val made = Released()
            val next = write(
                scope, "POST", "/boms/${made.ebom.id}/revisions", mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to made.root.revisionId), scope.editor, 201,
            )
            val item = ecoItem("BOM", next.id, next.revisionId) + ("fromRevisionId" to made.ebom.revisionId)
            val approvalId = submit(eco("ECO-N-${made.tag}", item), scope.approver)

            val (creation, publication) = race({ create(made) }, { approve(approvalId, scope.approver) })

            assertThat(listOf(creation.status, publication.status)).isIn(listOf(201, 409), listOf(409, 200))
            scope.version++
            if (creation.status == 201) {
                publication.expect(409, "STALE_VERSION")
                release(approvalId).expect(200)
            } else {
                creation.expect(409, "STALE_VERSION")
                create(made).expect(201)
                scope.version++
            }
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(get(scope, "/boms/${made.ebom.id}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
            val mbom = get(scope, "/boms?usage=MBOM&partId=${made.root.id}")["items"].single()
            assertThat(mbom["source"]["ebomRevisionId"].asText()).isEqualTo(made.ebom.revisionId)
        }
    }

    @Test
    fun mysqlPdmMbomLineMapFailureAtLastInsertRollsBackEverything() {
        val made = Released()
        val mbom = created(made)
        val before = get(scope, "/boms/${mbom.id}")
        val audits = count("select count(*) from core_audit_log")
        jdbc.execute(
            "alter table pdm_mbom_line_map add constraint ck_test_reject check (mbom_line_key <> '${keys(mbom)[1]}' or ebom_line_key <> '${made.source[2]}')",
        )
        try {
            assertThat(put(made, mbom).status).isGreaterThanOrEqualTo(400)
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop check ck_test_reject")
        }

        assertThat(get(scope, "/boms/${mbom.id}")).isEqualTo(before)
        assertThat(count("select count(*) from core_audit_log")).isEqualTo(audits)
        put(made, mbom).expect(200)
    }

    @Test
    fun mysqlPdmMbomSourceSwitchRollsBackThenCommitsOnce() {
        val made = Released()
        val mbom = created(made)
        val saved = write(scope, "PUT", "/boms/${mbom.id}/mbom", made.edited(mbom), scope.editor)["bom"]
        val target = write(
            scope, "POST", "/boms/${made.ebom.id}/revisions",
            mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to made.root.revisionId), scope.editor, 201,
        )
        val nextItem = ecoItem("BOM", target.id, target.revisionId) + ("fromRevisionId" to made.ebom.revisionId)
        val original = ecoItem("BOM", mbom.id, mbom.revisionId)
        release(submit(eco("ECO-S-${made.tag}", original, nextItem), scope.approver)).expect(200)
        val version = scope.version
        fun confirm() = call(
            "POST", "${scope.path}/boms/${mbom.id}/source-revisions", scope.editor, version,
            mapOf("mbomRevisionId" to mbom.revisionId, "sourceEbomRevisionId" to made.ebom.revisionId, "targetEbomRevisionId" to target.revisionId),
        )
        val tables = listOf("pdm_bom_revision", "pdm_bom_line", "pdm_mbom_source", "pdm_mbom_line_map", "core_audit_log")
        val before = tables.map { count("select count(*) from $it") }
        jdbc.execute("alter table pdm_mbom_line_map add constraint ck_switch_reject check (ebom_revision_id <> '${target.revisionId}')")
        try {
            assertThat(confirm().status).isGreaterThanOrEqualTo(400)
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop check ck_switch_reject")
        }
        assertThat(tables.map { count("select count(*) from $it") }).isEqualTo(before)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)
        val replies = race({ confirm() }, { confirm() }).sortedBy { it.status }
        val next = replies.first().expect(201)["result"]
        replies.last().expect(409, "STALE_VERSION")
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version + 1)
        assertThat(next["source"]["ebomRevisionId"].asText()).isEqualTo(target.revisionId)
        assertThat(links(next)).isEqualTo(links(saved))
        val old = get(scope, "/boms/${mbom.id}?revisionId=${mbom.revisionId}")["item"]
        assertThat(old["source"]).isEqualTo(saved["source"])
        assertThat(links(old)).isEqualTo(links(saved))
    }

    private fun create(made: Released): PdmReply = call(
        "POST", "${scope.path}/boms/mbom", scope.editor, scope.version,
        mapOf("sourceBomId" to made.ebom.id, "sourceRevisionId" to made.ebom.revisionId),
    )

    private fun created(made: Released): JsonNode = create(made).expect(201)["result"].also { scope.version++ }

    private fun put(made: Released, mbom: JsonNode): PdmReply =
        call("PUT", "${scope.path}/boms/${mbom.id}/mbom", scope.editor, scope.version, made.edited(mbom))

    private fun release(approvalId: String): PdmReply =
        approve(approvalId, scope.approver).also { if (it.status == 200) scope.version = it.json["projectVersion"].asLong() }

    private fun keys(bom: JsonNode): List<String> = bom["lines"].map { it["lineKey"].asText() }

    private fun links(bom: JsonNode) = bom["lineMappings"].map { it["lineKey"].asText() to it["sourceLineKey"].asText() }
}
