package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.yaml.snakeyaml.Yaml
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.bom.BomTreeDepthFixture
import java.io.File
import java.util.UUID

@PdmIntegrationTest
class EcnSourceHistoryHttpTest(@Autowired private val jdbc: JdbcTemplate) : BomTreeDepthFixture() {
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

    private inner class Fixture(number: String, withLine: Boolean = false) {
        val root = part(number)
        val child = if (withLine) part("$number-CHILD") else null
        val engineering = if (child == null) bom(root) else bom(root, line(child))
        val initial = issue(*listOfNotNull(target(root, type = "PART"), child?.let { target(it, type = "PART") }, target(engineering)).toTypedArray())
        val manufacturing = write(
            scope, "POST", "/boms/mbom",
            mapOf("sourceBomId" to engineering.id, "sourceRevisionId" to engineering.revisionId), status = 201,
        )
    }

    @Test
    fun `initial MBOM rejects a draft root without consuming the slot for a historical pin`() {
        val root = part("CREATE")
        val first = bom(root)
        issue(target(root, type = "PART"), target(first))
        val latest = revise(first, root)
        issue(target(latest, first))
        val draft = write(scope, "POST", "/parts/${root.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        jdbc.update("update pdm_bom_revision set root_part_revision_id = ? where id = ?", draft.revisionId, latest.revisionId)
        fun body(bom: JsonNode) = mapOf("sourceBomId" to bom.id, "sourceRevisionId" to bom.revisionId)
        fun snapshot() = listOf(
            jdbc.queryForList("select * from pdm_bom_view where scope_id = ? order by id", scope.id),
            listOf("core_revision", "pdm_bom_revision", "pdm_bom_line", "pdm_mbom_source", "pdm_mbom_line_map")
                .map { jdbc.queryForObject("select count(*) from $it", Long::class.java) },
            jdbc.queryForList("select version from pdm_scope where id = ?", scope.id),
            get(scope, "/audit")["items"],
        )
        assertThat(get(scope, "/boms?usage=MBOM")["items"]).isEmpty()
        val before = snapshot()
        var status = 0
        val capture = sql.capture {
            status = call("POST", "${scope.path}/boms/mbom", scope.editor, scope.version, body(latest)).status
        }
        val writes = capture.insertCount + capture.updateCount + capture.deleteCount
        val after = snapshot()
        println("initial MBOM status=$status writes=$writes unchanged=${before == after}")
        assertThat(status).isEqualTo(404)
        assertThat(writes).isZero()
        assertThat(after).isEqualTo(before)
        assertThat(get(scope, "/boms?usage=MBOM")["items"]).isEmpty()
        val expectedVersion = scope.version + 1
        val valid = write(scope, "POST", "/boms/mbom", body(first), scope.editor, 201)
        assertThat(scope.version).isEqualTo(expectedVersion)
        assertThat(jdbc.queryForObject("select version from pdm_scope where id = ?", Long::class.java, scope.id)).isEqualTo(expectedVersion)
        assertThat(jdbc.queryForObject(
            "select ebom_revision_id from pdm_mbom_source where mbom_revision_id = ?", String::class.java, valid.revisionId,
        )).isEqualTo(first.revisionId)
        assertThat(jdbc.queryForObject(
            "select count(*) from core_audit_log where subject_id = ? and action = 'BOM_CREATED'", Long::class.java, valid.id,
        )).isEqualTo(1L)
        println("retry historical=${first.revisionId} latest=${latest.revisionId} manufacturing=${valid.revisionId} version=$expectedVersion")
        assertThat(valid["source"]["ebomRevisionId"].asText()).isEqualTo(first.revisionId)
        assertThat(valid["lineMappings"]).isEmpty()
        assertThat(get(scope, "/boms?usage=MBOM")["items"].single().id).isEqualTo(valid.id)
    }

    @Test
    fun `unavailable source cannot erase saved mappings on note edit`() {
        val f = Fixture("SAVE", withLine = true)
        val m = f.manufacturing
        val key = m["lines"].single()["lineKey"].asText()
        val body = mapOf(
            "rootPartRevisionId" to f.root.revisionId,
            "lines" to listOf(line(requireNotNull(f.child)) + mapOf("lineKey" to key, "note" to "changed")),
            "mappings" to emptyList<Any>(),
        )
        jdbc.update("update core_revision set lifecycle_state = 'IN_WORK' where id = ?", f.engineering.revisionId)
        fun snapshot() = listOf(
            jdbc.queryForList("select * from pdm_mbom_line_map where mbom_revision_id = ?", m.revisionId),
            jdbc.queryForList("select * from pdm_bom_line where bom_revision_id = ?", m.revisionId),
            jdbc.queryForList("select version from pdm_scope where id = ?", scope.id),
            get(scope, "/audit")["items"],
        )
        assertThat(get(scope, "/boms/${m.id}")["item"]["lineMappings"].isNull).isTrue()
        val before = snapshot()
        assertThat(jdbc.queryForList("select * from pdm_mbom_line_map where mbom_revision_id = ?", m.revisionId)).hasSize(1)
        val status = call("PUT", "${scope.path}/boms/${m.id}/mbom", scope.editor, scope.version, body).status
        val after = snapshot()
        println("note PUT status=$status mappings=${before[0]} -> ${after[0]} unchanged=${before == after}")
        assertThat(after).isEqualTo(before)
        assertThat(status).isEqualTo(404)
        jdbc.update("update core_revision set lifecycle_state = 'RELEASED' where id = ?", f.engineering.revisionId)
        val saved = write(scope, "PUT", "/boms/${m.id}/mbom", body, scope.editor)["bom"]
        assertThat(saved["lineMappings"]).isEmpty()
        assertThat(saved["lines"].single()["note"].asText()).isEqualTo("changed")
    }

    @Test
    fun `same part draft root invalidates the pin across reads`() {
        val f = Fixture("ROOT")
        val m = f.manufacturing
        val id = issue(target(m))
        val diff = "${scope.path}/boms/${m.id}/source-diff?mbomRevisionId=${m.revisionId}"
        assertThat(call("GET", diff, scope.viewer).status).isEqualTo(200)
        assertThat(get(scope, "/boms/${m.id}")["item"]["source"]).isEqualTo(history(id).single()["after"]["source"])
        val draft = write(scope, "POST", "/parts/${f.root.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        jdbc.update("update pdm_bom_revision set root_part_revision_id = ? where id = ?", draft.revisionId, f.engineering.revisionId)
        assertThat(history(id).single()["after"]["source"].isNull).isTrue()
        assertThat(get(scope, "/boms/${m.id}")["item"]["source"].isNull).isTrue()
        assertThat(get(scope, "/boms?usage=MBOM")["items"].single()["source"].isNull).isTrue()
        assertThat(call("GET", diff, scope.viewer).status).isEqualTo(404)
    }

    @Test
    fun `comparison rejects mismatched and unreleased pins`() {
        val f = Fixture("DIFF")
        val m = f.manufacturing
        val wrong = Fixture("WRONG").engineering
        val draft = revise(f.engineering, f.root)
        val statuses = listOf(wrong, draft).map {
            jdbc.update("update pdm_mbom_source set ebom_revision_id = ? where mbom_revision_id = ?", it.revisionId, m.revisionId)
            call("GET", "${scope.path}/boms/${m.id}/source-diff", scope.viewer).status
        }
        assertThat(statuses).containsExactly(404, 404)
    }

    @Test
    fun `released order reads reject foreign predecessors targets and notice scope`() {
        val f = Fixture("ORDER")
        val first = issue(target(f.manufacturing))
        val next = revise(f.manufacturing, f.root)
        val notice = issue(target(next, f.manufacturing))
        val id = get(scope, "/ecns/$notice")["item"]["ecoId"].asText()
        val original = scope
        scope = newScope()
        val foreign = Fixture("FOREIGN")
        val other = scope.id
        scope = original
        fun checkOrder() {
            val detail = call("GET", "${scope.path}/ecos/$id", scope.viewer)
            val list = get(scope, "/ecos")["items"]
            assertThat(list.map { it["ecnId"].asText() }).contains(first)
            assertThat(list.map { it.id }).doesNotContain(id)
            assertThat(detail.status).isEqualTo(404)
        }
        jdbc.update("update pdm_eco_item set from_revision_id = ? where eco_id = ?", foreign.engineering.revisionId, id)
        checkOrder()
        jdbc.update("update pdm_eco_item set from_revision_id = ?, to_revision_id = ? where eco_id = ?", f.manufacturing.revisionId, foreign.engineering.revisionId, id)
        checkOrder()
        jdbc.update("update pdm_eco_item set to_revision_id = ?, released_name = null, released_number = null where eco_id = ?", next.revisionId, id)
        val valid = get(scope, "/ecos/$id")["item"]
        assertThat(valid["ecnId"].asText()).isEqualTo(notice)
        assertThat(get(scope, "/ecos")["items"].single { it.id == id }).isEqualTo(valid)
        jdbc.update("update pdm_ecn set scope_id = ? where id = ?", other, notice)
        checkOrder()
    }

    private fun revisionState(id: String): List<Any> {
        val ids = "select id from pdm_bom_revision where bom_id = ?"
        return listOf(
            jdbc.queryForList("select * from core_revision where owner_id = ? order by id", id),
            jdbc.queryForList("select * from pdm_bom_revision where bom_id = ? order by id", id),
            jdbc.queryForList("select * from pdm_mbom_source where mbom_revision_id in ($ids) order by mbom_revision_id", id),
            jdbc.queryForList("select * from pdm_bom_line where bom_revision_id in ($ids) order by id", id),
            jdbc.queryForList("select * from pdm_mbom_line_map where mbom_revision_id in ($ids) order by mbom_revision_id, mbom_line_key, ebom_line_key", id),
            jdbc.queryForList("select version from pdm_scope where id = ?", scope.id),
            get(scope, "/audit")["items"],
        )
    }

    private fun rejectCopy(change: String) {
        val f = Fixture("COPY", withLine = true)
        val m = f.manufacturing
        if (change == "NEW_REVISION") issue(target(m))
        val draft = write(scope, "POST", "/parts/${f.root.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        jdbc.update("update pdm_bom_revision set root_part_revision_id = ? where id = ?", draft.revisionId, f.engineering.revisionId)
        assertThat(get(scope, "/boms/${m.id}")["item"]["source"].isNull).isTrue()
        val before = revisionState(m.id)
        val body = mapOf("change" to change, "rootPartRevisionId" to f.root.revisionId)
        var status = 0
        val capture = sql.capture {
            status = call("POST", "${scope.path}/boms/${m.id}/revisions", scope.editor, scope.version, body).status
        }
        val after = revisionState(m.id)
        val writes = capture.insertCount + capture.updateCount + capture.deleteCount
        println("revision $change status=$status writes=$writes before=${before.map { it.hashCode() }} after=${after.map { it.hashCode() }}")
        assertThat(status).isEqualTo(404)
        assertThat(after).isEqualTo(before)
        assertThat(writes).isZero()
        jdbc.update("update pdm_bom_revision set root_part_revision_id = ? where id = ?", f.root.revisionId, f.engineering.revisionId)
        val valid = write(scope, "POST", "/boms/${m.id}/revisions", body, scope.editor, 201)
        assertThat(valid.revisionId).isNotEqualTo(m.revisionId)
        assertThat(valid["source"]).isEqualTo(m["source"])
        assertThat(valid["lineMappings"]).isEqualTo(m["lineMappings"])
    }

    @Test
    fun `invalid source prevents ordinary iteration before writes`() = rejectCopy("NEW_ITERATION")

    @Test
    fun `invalid source prevents ordinary revision before writes`() = rejectCopy("NEW_REVISION")

    @Test
    fun `intentional empty mappings survive ordinary iteration and revision`() {
        val f = Fixture("EMPTY", withLine = true)
        val m = f.manufacturing
        val key = m["lines"].single()["lineKey"].asText()
        val body = mapOf(
            "rootPartRevisionId" to f.root.revisionId,
            "lines" to listOf(line(requireNotNull(f.child)) + ("lineKey" to key)),
            "mappings" to emptyList<Any>(),
        )
        write(scope, "PUT", "/boms/${m.id}/mbom", body, scope.editor)
        val iteration = write(
            scope, "POST", "/boms/${m.id}/revisions",
            mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to f.root.revisionId), status = 201,
        )
        issue(target(iteration))
        val revision = revise(iteration, f.root)
        for (copy in listOf(iteration, revision)) {
            assertThat(copy["source"]).isEqualTo(m["source"])
            assertThat(copy["lineMappings"].isArray).isTrue()
            assertThat(copy["lineMappings"]).isEmpty()
            assertThat(copy["lines"].single()["lineKey"].asText()).isEqualTo(key)
        }
    }

    @Test
    fun `automatic and explicit comparison reject a released target with draft root`() {
        val f = Fixture("TARGET")
        val second = revise(f.engineering, f.root)
        issue(target(second, f.engineering))
        val path = "/boms/${f.manufacturing.id}/source-diff"
        val exact = "$path?targetEbomRevisionId=${second.revisionId}"
        val valid = get(scope, path)["item"]
        assertThat(valid["target"]["ebomRevisionId"].asText()).isEqualTo(second.revisionId)
        assertThat(get(scope, exact)["item"]).isEqualTo(valid)
        val draft = write(scope, "POST", "/parts/${f.root.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        jdbc.update("update pdm_bom_revision set root_part_revision_id = ? where id = ?", draft.revisionId, second.revisionId)
        assertThat(get(scope, "/boms/${f.manufacturing.id}")["item"]["source"]).isEqualTo(valid["source"])
        val statuses = listOf(path, exact).map { call("GET", scope.path + it, scope.viewer).status }
        println("comparison automatic and explicit statuses=$statuses")
        assertThat(statuses).containsExactly(404, 404)
    }

    private fun path(id: String) = "/ecns/$id/source-history"
    private fun history(id: String) = get(scope, path(id))["items"]

    // The list remains usable when one notice cannot be safely represented by the required item schema.
    private fun assertHidden(notice: String) {
        assertThat(call("GET", "${scope.path}/ecns/$notice", scope.viewer).status).isEqualTo(404)
        assertThat(get(scope, "/ecns")["items"].map { it.id }).doesNotContain(notice)
    }

    @Test
    fun `both notice reads reject a stored revision owned by a different target`() {
        val f = Fixture("VALID")
        val first = issue(target(f.manufacturing))
        val next = revise(f.manufacturing, f.root)
        val notice = issue(target(next, f.manufacturing))
        val other = Fixture("OTHER")
        val otherNotice = issue(target(other.manufacturing))
        jdbc.update("update pdm_eco_item set from_revision_id = ? where to_revision_id = ?", other.manufacturing.revisionId, next.revisionId)
        assertHidden(notice)
        jdbc.update(
            "update pdm_eco_item set from_revision_id = ?, to_revision_id = ? where to_revision_id = ?",
            f.manufacturing.revisionId, other.manufacturing.revisionId, next.revisionId,
        )
        assertHidden(notice)
        assertThat(get(scope, "/ecns")["items"].map { it.id }).contains(first, otherNotice)
    }

    @Test
    fun `serialized nullable history follows the documented object schemas`() {
        val spec = File(System.getProperty("plm.repo.root"), "docs/pdm/openapi.yaml")
        val api = mapper.valueToTree<JsonNode>(Yaml().load<Any>(spec.readText()))
        val schemas = api["components"]["schemas"]
        // Validate the subset used by this operation, including required nullable properties.
        fun valid(value: JsonNode, schema: JsonNode): Boolean {
            if (schema.has("\$ref")) return valid(value, schemas[schema["\$ref"].asText().substringAfterLast('/')])
            if (schema.has("allOf") || !schema.has("type")) return false
            if (value.isNull) return schema.path("nullable").asBoolean()
            if (schema.has("enum") && schema["enum"].none { it == value }) return false
            return when (schema["type"].asText()) {
                "string" -> value.isTextual
                "integer" -> value.isIntegralNumber
                "boolean" -> value.isBoolean
                "array" -> value.isArray && value.all { valid(it, schema["items"]) }
                "object" -> value.isObject && schema["required"].all { value.has(it.asText()) } &&
                    schema["properties"].fields().asSequence().all { (key, child) -> !value.has(key) || valid(value[key], child) }
                else -> false
            }
        }
        val schema = api["paths"]["/pdm/scopes/{scopeId}/ecns/{ecnId}/source-history"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
        val f = Fixture("SHAPE")
        val first = issue(target(f.manufacturing))
        val next = revise(f.manufacturing, f.root)
        val notice = issue(target(next, f.manufacturing))
        assertThat(valid(get(scope, path(first)), schema)).isTrue()
        val complete = get(scope, path(notice))
        assertThat(valid(complete, schema)).isTrue()
        val side = complete["items"].single()["after"] as com.fasterxml.jackson.databind.node.ObjectNode
        val source = side["source"] as com.fasterxml.jackson.databind.node.ObjectNode
        val oldId = source["ebomRevisionId"].asText()
        source.putNull("ebomRevisionId")
        assertThat(valid(complete, schema)).isFalse()
        source.put("ebomRevisionId", oldId)
        side.putNull("revision")
        assertThat(valid(complete, schema)).isFalse()
        jdbc.update("delete from pdm_mbom_source where mbom_revision_id = ?", next.revisionId)
        val missing = get(scope, path(notice))
        assertThat(valid(missing, schema)).isTrue()
        val unavailable = missing["items"].single()["after"] as com.fasterxml.jackson.databind.node.ObjectNode
        unavailable.remove("source")
        assertThat(valid(missing, schema)).isFalse()
        unavailable.put("source", "invalid")
        assertThat(valid(missing, schema)).isFalse()
    }

    @Test
    fun `exact pins survive equal structures later releases and part rename without changing evidence`() {
        val f = Fixture("P-100", withLine = true)
        assertThat(history(f.initial)).isEmpty()
        val first = issue(target(f.manufacturing))
        assertThat(history(first).single()["firstRelease"].asBoolean()).isTrue()
        val e2 = revise(f.engineering, f.root)
        issue(target(e2, f.engineering))
        val m2 = revise(f.manufacturing, f.root)
        // Synthetic draft only. Both released EBOMs have the same rows and keys.
        val key = f.engineering["lines"][0]["lineKey"].asText()
        val mKey = m2["lines"][0]["lineKey"].asText()
        jdbc.update("delete from pdm_mbom_line_map where mbom_revision_id = ?", m2.revisionId)
        jdbc.update("update pdm_mbom_source set ebom_revision_id = ? where mbom_revision_id = ?", e2.revisionId, m2.revisionId)
        jdbc.update(
            "insert into pdm_mbom_line_map (mbom_revision_id, mbom_line_key, ebom_revision_id, ebom_line_key) values (?, ?, ?, ?)",
            m2.revisionId, mKey, e2.revisionId, key,
        )
        val notice = issue(target(m2, f.manufacturing))
        val issued = get(scope, "/ecns/$notice")["item"]
        val linked = get(scope, "/boms/${m2.id}?revisionId=${m2.revisionId}")["item"]
        assertThat(linked["source"]["ebomRevisionId"].asText()).isEqualTo(e2.revisionId)
        assertThat(linked["lineMappings"].single()["sourceLineKey"].asText()).isEqualTo(key)
        val evidenceSql = "select content from pdm_eco_impact where eco_id = ? and format_version = 1"
        val evidence = jdbc.queryForObject(evidenceSql, String::class.java, issued["ecoId"].asText())
        val row = history(notice).single()
        assertThat(row["firstRelease"].asBoolean()).isFalse()
        assertThat(row["before"]["revision"]["revisionId"].asText()).isEqualTo(f.manufacturing.revisionId)
        assertThat(row["after"]["revision"]["revisionId"].asText()).isEqualTo(m2.revisionId)
        assertThat(row["before"]["source"]["ebomRevisionId"].asText()).isEqualTo(f.engineering.revisionId)
        assertThat(row["after"]["source"]["ebomRevisionId"].asText()).isEqualTo(e2.revisionId)
        assertThat(row["name"].asText()).isEqualTo(f.root["name"].asText())
        val m3 = revise(m2, f.root)
        val later = history(issue(target(m3, m2))).single()
        assertThat(later["before"]["source"]).isEqualTo(later["after"]["source"])
        issue(target(revise(e2, f.root), e2))
        val next = write(scope, "POST", "/parts/${f.root.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        write(scope, "PUT", "/parts/${next.id}", mapOf("name" to "Renamed", "unit" to "EA"))
        issue(target(next, f.root, "PART"))
        assertThat(history(notice).single()).isEqualTo(row)
        assertThat(get(scope, "/ecns/$notice")["item"]).isEqualTo(issued)
        assertThat(jdbc.queryForObject(evidenceSql, String::class.java, issued["ecoId"].asText())).isEqualTo(evidence)
        jdbc.update("update pdm_eco_item set released_number = null, released_name = null where eco_id = ?", issued["ecoId"].asText())
        assertThat(history(notice).single()).isEqualTo(row)
    }

    @Test
    fun `missing foreign and mismatched references never become first release or reveal identifiers`() {
        val f = Fixture("LOCAL")
        issue(target(f.manufacturing))
        val next = revise(f.manufacturing, f.root)
        val notice = issue(target(next, f.manufacturing))
        val unreleased = revise(f.engineering, f.root)
        val other = Fixture("OTHER")
        val local = scope
        scope = newScope()
        val foreign = Fixture("FOREIGN", withLine = true)
        assertThat(call("GET", scope.path + path(notice), scope.viewer).status).isEqualTo(404)
        scope = local
        for (invalid in listOf(other.engineering, foreign.engineering, f.manufacturing, unreleased)) {
            jdbc.update("update pdm_mbom_source set ebom_revision_id = ? where mbom_revision_id = ?", invalid.revisionId, next.revisionId)
            val row = history(notice).single()
            assertThat(row["after"]["source"].isNull).isTrue()
            assertThat(row["after"].toString()).doesNotContain(invalid.revisionId)
            val linked = get(scope, "/boms/${next.id}?revisionId=${next.revisionId}")["item"]
            assertThat(linked.revisionId).isEqualTo(next.revisionId)
            assertThat(linked.toString()).doesNotContain(foreign.engineering["lines"][0]["lineKey"].asText())
            listOf("source", "lineMappings", "unmappedSourceLineKeys", "unmappedLineKeys", "quantityComparisons").forEach {
                assertThat(linked[it].isNull).describedAs(it).isTrue()
            }
            val summary = get(scope, "/boms?usage=MBOM")["items"].single { it.id == next.id }
            assertThat(summary["source"].isNull).isTrue()
        }
        jdbc.update("delete from pdm_mbom_source where mbom_revision_id = ?", next.revisionId)
        jdbc.update("update pdm_eco_item set from_revision_id = ? where to_revision_id = ?", foreign.engineering.revisionId, next.revisionId)
        val row = history(notice).single()
        assertThat(row["before"].isNull).isTrue()
        assertThat(row["firstRelease"].asBoolean()).isFalse()
        assertThat(row["after"]["source"].isNull).isTrue()
        assertThat(row.toString()).doesNotContain(foreign.engineering.revisionId)
        assertHidden(notice)
        assertThat(call("GET", scope.path + path("invalid"), scope.viewer).status).isEqualTo(404)
        assertThat(call("GET", scope.path + path(notice), scope.outsider).status).isEqualTo(403)
        write(scope, "DELETE", "/members/${uid(scope.viewer)}", null, scope.manager)
        assertThat(call("GET", scope.path + path(notice), scope.viewer).status).isEqualTo(403)
    }

    @Test
    fun `a notice cannot reveal targets of a nonreleased or foreign ECO`() {
        val f = Fixture("SCOPE")
        val notice = issue(target(f.manufacturing))
        val ecoId = get(scope, "/ecns/$notice")["item"]["ecoId"].asText()
        jdbc.update("update pdm_eco set status = 'DRAFT' where id = ?", ecoId)
        assertThat(call("GET", scope.path + path(notice), scope.viewer).status).isEqualTo(404)
        assertHidden(notice)
        val other = newScope()
        jdbc.update("update pdm_eco set status = 'RELEASED', scope_id = ? where id = ?", other.id, ecoId)
        assertHidden(notice)
        assertThat(call("GET", scope.path + path(notice), scope.viewer).status).isEqualTo(404)
    }

    @Test
    fun `mixed targets stay ordered and reads have constant query count`() {
        fun reads(size: Int): Int {
            val rows = List(size) { Fixture("R-$size-$it").manufacturing }
            val targets = rows.map { target(it) } + listOf(target(part("Extra-$size"), type = "PART"))
            val notice = issue(*targets.toTypedArray())
            val version = scope.version
            val capture = sql.capture {
                val detail = get(scope, "/ecns/$notice")["item"]
                assertThat(get(scope, "/ecns")["items"].single { it.id == notice }).isEqualTo(detail)
                assertThat(get(scope, "/boms?usage=MBOM")["items"].all { !it["source"].isNull }).isTrue()
                val response = get(scope, path(notice))
                assertThat(response["scopeVersion"].asLong()).isEqualTo(version)
                assertThat(response["items"].map { it["mbomId"].asText() }).isEqualTo(rows.map { it.id })
            }
            assertThat(capture.insertCount + capture.updateCount + capture.deleteCount).isZero()
            return capture.selectCount
        }
        assertThat(reads(6)).isEqualTo(reads(1))
    }
}
