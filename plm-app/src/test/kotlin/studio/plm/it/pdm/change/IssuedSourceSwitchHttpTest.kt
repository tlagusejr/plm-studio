package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.bom.BomTreeDepthFixture
import java.util.UUID

@PdmIntegrationTest
class IssuedSourceSwitchHttpTest : BomTreeDepthFixture() {
    private fun target(node: JsonNode, previous: JsonNode? = null, type: String = "BOM") =
        mapOf("entityType" to type, "entityId" to node.id, "fromRevisionId" to previous?.revisionId, "toRevisionId" to node.revisionId)

    private fun issue(vararg targets: Map<String, String?>): String {
        val body = mapOf("number" to UUID.randomUUID().toString(), "title" to "Issue")
        val id = write(scope, "POST", "/ecos", body, status = 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "Issue", "items" to targets.toList()))
        val approval = write(scope, "POST", "/ecos/$id/submit", mapOf("approverIds" to listOf(uid(scope.approver))))
        val approvalId = approval["lastApprovalId"].asText()
        val result = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = result["projectVersion"].asLong()
        return get(scope, "/ecos/$id")["item"]["ecnId"].asText()
    }

    private fun revise(bom: JsonNode, root: JsonNode) = write(
        scope, "POST", "/boms/${bom.id}/revisions",
        mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId), status = 201,
    )

    private fun history(id: String) = get(scope, "/ecns/$id/source-history")["items"].single()

    private fun released(bom: JsonNode): JsonNode {
        val item = get(scope, "/boms/${bom.id}?revisionId=${bom.revisionId}")["item"]
        assertThat(item.revisionId).isEqualTo(bom.revisionId)
        assertThat(item["revision"]["state"].asText()).isEqualTo("RELEASED")
        return item
    }

    private fun assertSide(side: JsonNode, manufacturing: JsonNode, engineering: JsonNode) {
        assertThat(side.revisionId).isEqualTo(manufacturing.revisionId)
        assertThat(side["source"]["ebomBomId"].asText()).isEqualTo(engineering.id)
        assertThat(side["source"]["ebomRevisionId"].asText()).isEqualTo(engineering.revisionId)
        assertThat(side["source"]).isEqualTo(manufacturing["source"])
    }

    private fun noticeItem(id: String, current: JsonNode, previous: JsonNode? = null): JsonNode {
        val notice = get(scope, "/ecns/$id")["item"]
        assertThat(notice.id).isEqualTo(id)
        val item = notice["items"].single()
        assertThat(item["entityType"].asText()).isEqualTo("BOM")
        assertThat(item["entityId"].asText()).isEqualTo(current.id)
        assertThat(item["usage"].asText()).isEqualTo("MBOM")
        if (previous == null) {
            assertThat(item["from"].isNull).isTrue()
        } else {
            assertThat(item["from"]["revisionId"].asText()).isEqualTo(previous.revisionId)
        }
        assertThat(item["to"]["revisionId"].asText()).isEqualTo(current.revisionId)
        assertThat(item["to"]["state"].asText()).isEqualTo("RELEASED")
        return notice
    }

    @Test
    fun equalRowsKeepTheirLinksAndIssuedSourcesAcrossTwoSwitches() {
        val root = part("JOINT-ROOT")
        val child = part("JOINT-CHILD")
        val e1 = bom(root, line(child))
        issue(target(root, type = "PART"), target(child, type = "PART"), target(e1))
        val m1 = write(
            scope, "POST", "/boms/mbom",
            mapOf("sourceBomId" to e1.id, "sourceRevisionId" to e1.revisionId), status = 201,
        )
        val first = issue(target(m1))
        val original = released(m1)
        val mapping = original["lineMappings"].single()
        assertThat(mapping["lineKey"]).isEqualTo(original["lines"].single()["lineKey"])
        assertThat(mapping["sourceLineKey"]).isEqualTo(e1["lines"].single()["lineKey"])
        val firstNotice = noticeItem(first, original)
        val initial = history(first)
        assertThat(initial["firstRelease"].booleanValue()).isTrue()
        assertThat(initial["before"].isNull).isTrue()
        assertSide(initial["after"], original, e1)

        fun releaseNext(source: JsonNode): JsonNode {
            val next = revise(source, root)
            issue(target(next, source))
            assertThat(next.id).isEqualTo(source.id)
            assertThat(next.revisionId).isNotEqualTo(source.revisionId)
            val published = released(next)
            assertThat(published["lines"]).isEqualTo(released(source)["lines"])

            return published
        }

        val e2 = releaseNext(e1)
        val e3 = releaseNext(e2)
        val latest = get(scope, "/boms/${e1.id}")["item"]
        assertThat(latest.revisionId).isEqualTo(e3.revisionId)
        assertThat(latest["latestRevisionId"].asText()).isEqualTo(e3.revisionId)
        assertThat(latest["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(released(e2)["latestRevisionId"].asText()).isEqualTo(e3.revisionId)
        assertThat(e2["revision"]["sequenceNo"].asInt()).isGreaterThan(e1["revision"]["sequenceNo"].asInt())
        assertThat(e3["revision"]["sequenceNo"].asInt()).isGreaterThan(e2["revision"]["sequenceNo"].asInt())

        fun switchAndIssue(previous: JsonNode, source: JsonNode, next: JsonNode): Pair<JsonNode, String> {
            val path = "/boms/${previous.id}"
            val query = "mbomRevisionId=${previous.revisionId}&targetEbomRevisionId=${next.revisionId}"
            val review = get(scope, "$path/source-diff?$query", scope.editor)
            assertThat(review["scopeVersion"].asLong()).isEqualTo(scope.version)
            val diff = review["item"]
            assertThat(diff["bomId"].asText()).isEqualTo(previous.id)
            assertThat(diff["source"]["ebomBomId"].asText()).isEqualTo(e1.id)
            assertThat(diff["target"]["ebomBomId"].asText()).isEqualTo(e1.id)
            assertThat(diff["status"].asText()).isEqualTo("NO_CHANGE")
            assertThat(diff["entries"]).isEmpty()
            assertThat(diff["mbomRevisionId"].asText()).isEqualTo(previous.revisionId)
            assertThat(diff["source"]["ebomRevisionId"].asText()).isEqualTo(source.revisionId)
            assertThat(diff["target"]["ebomRevisionId"].asText()).isEqualTo(next.revisionId)
            // write sends the reviewed scope version as If-Match and verifies a single increment.
            val draft = write(
                scope, "POST", "$path/source-revisions", mapOf(
                    "mbomRevisionId" to previous.revisionId,
                    "sourceEbomRevisionId" to source.revisionId,
                    "targetEbomRevisionId" to next.revisionId,
                    "acknowledgeLostLinks" to false,
                ), status = 201,
            )
            assertThat(draft.id).isEqualTo(previous.id)
            assertThat(draft.revisionId).isNotEqualTo(previous.revisionId)
            assertThat(draft["revision"]["state"].asText()).isEqualTo("IN_WORK")
            assertThat(draft["source"]["ebomRevisionId"].asText()).isEqualTo(next.revisionId)
            val notice = issue(target(draft, previous))
            val current = released(draft)
            for (key in listOf("lines", "lineMappings", "rootPartRevisionId")) {
                assertThat(current.required(key)).isEqualTo(original.required(key))
            }
            val row = history(notice)
            assertThat(row["mbomId"].asText()).isEqualTo(previous.id)
            assertThat(row["firstRelease"].asText()).isEqualTo("false")
            assertSide(row["before"], previous, source)
            assertSide(row["after"], current, next)
            return current to notice
        }

        val (m2, second) = switchAndIssue(original, e1, e2)
        val switched = history(second)
        val issued = noticeItem(second, m2, original)
        val (m3, third) = switchAndIssue(m2, e2, e3)
        noticeItem(third, m3, m2)
        assertThat(noticeItem(first, original)).isEqualTo(firstNotice)
        assertThat(history(first)).isEqualTo(initial)
        assertThat(history(second)).isEqualTo(switched)
        assertThat(noticeItem(second, m2, original)).isEqualTo(issued)
        for (old in listOf(original, m2)) {
            val reread = released(old)
            for (key in listOf("lines", "lineMappings", "source")) {
                assertThat(reread[key]).isEqualTo(old[key])
            }
        }
    }

    @Test
    fun switchedMappingSurvivesANoteOnlySaveAndRelease(@Autowired jdbc: JdbcTemplate) {
        val root = part("NOTE-ROOT")
        val child = part("NOTE-CHILD")
        val e1 = bom(root, line(child))
        issue(target(root, type = "PART"), target(child, type = "PART"), target(e1))
        val m1 = write(
            scope, "POST", "/boms/mbom",
            mapOf("sourceBomId" to e1.id, "sourceRevisionId" to e1.revisionId), status = 201,
        )
        val first = issue(target(m1))
        val original = released(m1)
        val firstNotice = noticeItem(first, original)
        val firstHistory = history(first)
        val e2 = revise(e1, root)
        issue(target(e2, e1))
        val path = "/boms/${m1.id}"
        val review = get(scope, "$path/source-diff?mbomRevisionId=${m1.revisionId}&targetEbomRevisionId=${e2.revisionId}")
        assertThat(review["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(review["item"]["target"]["ebomRevisionId"].asText()).isEqualTo(e2.revisionId)
        val draft = write(
            scope, "POST", "$path/source-revisions", mapOf(
                "mbomRevisionId" to m1.revisionId, "sourceEbomRevisionId" to e1.revisionId,
                "targetEbomRevisionId" to e2.revisionId, "acknowledgeLostLinks" to false,
            ), status = 201,
        )
        assertThat(draft.revisionId).isNotEqualTo(m1.revisionId)
        assertThat(draft["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(draft["source"]["ebomRevisionId"].asText()).isEqualTo(e2.revisionId)
        assertThat(draft["lineMappings"]).isEqualTo(original["lineMappings"])
        val row = draft["lines"].single()
        val key = original["lines"].single()["lineKey"].asText()
        val sourceKey = released(e2)["lines"].single()["lineKey"].asText()
        val link = draft["lineMappings"].single()
        assertThat(link["lineKey"].asText()).isEqualTo(key)
        assertThat(link["sourceLineKey"].asText()).isEqualTo(sourceKey)
        // The detail DTO exposes line keys but the map also stores its own engineering revision ID.
        fun assertStoredEdge(mbom: JsonNode, ebom: JsonNode) {
            val edge = jdbc.queryForList(
                "select mbom_line_key, ebom_revision_id, ebom_line_key from pdm_mbom_line_map where mbom_revision_id = ?",
                mbom.revisionId,
            ).single()
            assertThat(edge["mbom_line_key"]).isEqualTo(key)
            assertThat(edge["ebom_revision_id"]).isEqualTo(ebom.revisionId)
            assertThat(edge["ebom_line_key"]).isEqualTo(sourceKey)
        }
        assertStoredEdge(draft, e2)
        val note = "Inspect after forming"
        assertThat(row["note"].asText()).isNotEqualTo(note)
        val fields = listOf("lineKey", "sortNo", "childPartId", "childPartRevisionId", "childBomRevisionId", "quantity", "unit")
        val input = fields.associateWith { row[it] } + ("note" to note)
        val version = scope.version
        val saved = write(scope, "PUT", "$path/mbom", mapOf(
            "rootPartRevisionId" to root.revisionId, "lines" to listOf(input),
            "mappings" to listOf(mapOf("targetLineKey" to key, "sourceLineKey" to sourceKey)),
        ))
        assertThat(scope.version).isEqualTo(version + 1)
        assertThat(saved["createdLines"]).isEmpty()
        val reread = get(scope, "$path?revisionId=${draft.revisionId}")
        assertThat(reread["scopeVersion"].asLong()).isEqualTo(version + 1)
        fun assertSaved(item: JsonNode) {
            assertThat(item.revisionId).isEqualTo(draft.revisionId)
            assertThat(item["source"]).isEqualTo(draft["source"])
            assertThat(item["lineMappings"]).isEqualTo(draft["lineMappings"])
            val edited = item["lines"].single()
            assertThat(edited["lineKey"].asText()).isEqualTo(key)
            assertThat(edited["note"].asText()).isEqualTo(note)
            for (field in fields) assertThat(edited[field]).isEqualTo(row[field])
        }
        assertSaved(saved["bom"])
        assertSaved(reread["item"])
        assertStoredEdge(draft, e2)
        val second = issue(target(draft, original))
        val published = released(draft)
        assertSaved(published)
        assertStoredEdge(published, e2)
        assertStoredEdge(original, e1)
        noticeItem(second, published, original)
        assertSide(history(second)["before"], original, e1)
        assertSide(history(second)["after"], published, e2)
        val old = released(original)
        for (field in listOf("lines", "lineMappings", "source")) assertThat(old[field]).isEqualTo(original[field])
        assertThat(noticeItem(first, original)).isEqualTo(firstNotice)
        assertThat(history(first)).isEqualTo(firstHistory)
    }
}
