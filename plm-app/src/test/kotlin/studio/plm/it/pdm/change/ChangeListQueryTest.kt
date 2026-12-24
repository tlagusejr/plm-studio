package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest

/** ECO, ECN, ECR 목록은 건수와 관계없이 같은 수의 질의로 읽고, 한 건씩 조회한 값과 같다. */
@PdmIntegrationTest
class ChangeListQueryTest : PdmFixture() {
    private class Target(val type: String, val id: String, val revisionId: String) {
        val ecoItem get() = mapOf("entityType" to type, "entityId" to id, "toRevisionId" to revisionId)
        val ecrItem get() = mapOf("entityType" to type, "entityId" to id, "revisionId" to revisionId)
    }

    @Test
    fun `LIST-01 목록의 SELECT 수는 1건과 20건 이상에서 같다`() {
        val small = newScope()
        val smallTargets = mixedTargets(small, "ONE")
        releasedEco(small, "ECO-ONE", smallTargets)
        val oneEco = selects(small, "/ecos", 1)
        val oneEcn = selects(small, "/ecns", 1)
        linkEco(small, approvedEcr(small, "ECR-ONE", smallTargets), "ECO-FROM-ECR")
        val oneEcr = selects(small, "/ecrs", 1)

        val large = newScope()
        val largeTargets = mixedTargets(large, "MANY")
        releasedEco(large, "ECO-MANY", largeTargets)
        repeat(19) { releasedEco(large, "ECO-R$it", listOf(document(large, "DOC-R$it"))) }
        repeat(20) { index ->
            val ecr = approvedEcr(large, "ECR-$index", largeTargets)
            if (index % 2 == 0) linkEco(large, ecr, "ECO-L$index")
        }

        assertThat(selects(large, "/ecos", 30)).isEqualTo(oneEco)
        assertThat(selects(large, "/ecns", 20)).isEqualTo(oneEcn)
        assertThat(selects(large, "/ecrs", 20)).isEqualTo(oneEcr)
    }

    @Test
    fun `LIST-02 상태가 섞여도 순서와 고정된 이름, 연결이 맞고 한 건 조회와 같다`() {
        val scope = newScope()
        assertThat(listOf("/ecos", "/ecns", "/ecrs").map { get(scope, it)["items"].size() }).containsOnly(0)
        val (part, child, bom, doc) = mixedTargets(scope, "MIX")
        releasedEco(scope, "ECO-C", listOf(doc, bom, child, part))
        // 발행한 뒤 문서 제목을 바꾼다. ECO와 ECN은 발행 때 이름을, ECR은 지금 이름을 보여 준다.
        write(scope, "POST", "/documents/${doc.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        write(scope, "PUT", "/documents/${doc.id}", mapOf("title" to "바뀐 제목"))
        createEco(scope, "ECO-A", emptyList())
        createEco(scope, "ECO-D", listOf(document(scope, "DOC-DRAFT"), part(scope, "PART-DRAFT")))
        submitEco(scope, createEco(scope, "ECO-B", listOf(document(scope, "DOC-REVIEW"))))
        createEcr(scope, "ECR-B", emptyList())
        createEcr(scope, "ECR-C", listOf(bom))
        linkEco(scope, approvedEcr(scope, "ECR-A", listOf(doc, part)), "ECO-E")

        val ecos = get(scope, "/ecos")["items"]
        assertThat(ecos.map { it["number"].asText() to it["status"].asText() }).containsExactly(
            "ECO-A" to "DRAFT", "ECO-B" to "IN_REVIEW", "ECO-C" to "RELEASED", "ECO-D" to "DRAFT", "ECO-E" to "DRAFT",
        )
        assertThat(ecos.map { labels(it) }).containsExactly(
            emptyList(),
            listOf("DOC-REVIEW/DOC-REVIEW 이름"),
            listOf("MIX-DOC/MIX-DOC 이름", "MIX-ROOT/MIX-ROOT 이름", "MIX-CHILD/MIX-CHILD 이름", "MIX-ROOT/MIX-ROOT 이름"),
            listOf("DOC-DRAFT/DOC-DRAFT 이름", "PART-DRAFT/PART-DRAFT 이름"),
            emptyList(),
        )
        val ecns = get(scope, "/ecns")["items"]
        assertThat(ecns.map { it["ecoNumber"].asText() }).containsExactly("ECO-C")
        assertThat(labels(ecns.single())).isEqualTo(labels(ecos[2]))
        assertThat(ecos.map { it["ecnId"] }.filter { !it.isNull }).containsExactly(ecns.single()["id"])

        val ecrs = get(scope, "/ecrs")["items"]
        assertThat(ecrs.map { it["number"].asText() to it["status"].asText() })
            .containsExactly("ECR-A" to "APPROVED", "ECR-B" to "DRAFT", "ECR-C" to "DRAFT")
        assertThat(ecrs.map { labels(it) })
            .containsExactly(listOf("MIX-DOC/바뀐 제목", "MIX-ROOT/MIX-ROOT 이름"), emptyList(), listOf("MIX-ROOT/MIX-ROOT 이름"))
        assertThat(ecrs.map { it["ecoNumber"].asText(null) }).containsExactly("ECO-E", null, null)
        assertThat(ecos.map { it["ecrId"].asText(null) }).containsExactly(null, null, null, null, ecrs[0]["id"].asText())

        listOf("/ecos" to ecos, "/ecns" to ecns, "/ecrs" to ecrs).forEach { (path, items) ->
            items.forEach { assertThat(get(scope, "$path/${it["id"].asText()}")["item"]).describedAs(path).isEqualTo(it) }
        }
    }

    @Test
    fun `LIST-03 같은 대상을 담은 여러 건이 저마다 변경 전후 개정을 보여 준다`() {
        val scope = newScope()
        val first = document(scope, "DOC-SHARED")
        releasedEco(scope, "ECO-1", listOf(first))
        val revised = write(scope, "POST", "/documents/${first.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        val second = revised["latestRevisionId"].asText()
        val ecoId = createEco(scope, "ECO-2", emptyList())
        val change = mapOf("entityType" to "DOCUMENT", "entityId" to first.id, "fromRevisionId" to first.revisionId, "toRevisionId" to second)
        write(scope, "PUT", "/ecos/$ecoId", mapOf("title" to "변경", "items" to listOf(change)))
        listOf("ECR-1", "ECR-2").forEach { createEcr(scope, it, listOf(first)) }

        fun revision(node: JsonNode) = if (node.isNull) null else node["revisionId"].asText() to node["state"].asText()
        val released = first.revisionId to "RELEASED"
        assertThat(get(scope, "/ecos")["items"].map { eco -> eco["items"].single().let { revision(it["from"]) to revision(it["to"]) } })
            .containsExactly(null to released, released to (second to "IN_WORK"))
        assertThat(get(scope, "/ecns")["items"].map { ecn -> ecn["items"].single().let { revision(it["from"]) to revision(it["to"]) } })
            .containsExactly(null to released)
        assertThat(get(scope, "/ecrs")["items"].map { revision(it["items"].single()["revision"]) }).containsExactly(released, released)
    }

    @Test
    fun `LIST-04 권한이 없으면 목록 데이터를 읽기 전에 거절한다`() {
        val scope = newScope()
        releasedEco(scope, "ECO-SECRET", listOf(document(scope, "DOC-SECRET")))

        listOf("/ecos", "/ecns", "/ecrs").forEach { path ->
            val captured = sql.capture { call("GET", scope.path + path, scope.outsider).expect(403, "FORBIDDEN") }
            assertThat(captured.statements.filter { sql -> TABLES.any(sql::touches) }).describedAs(path).isEmpty()
        }
    }

    /** 항목 수를 확인하고 그 목록을 읽는 SELECT 수를 돌려준다. */
    private fun selects(scope: Scope, path: String, expected: Int): Int {
        val captured = sql.capture { assertThat(get(scope, path)["items"]).hasSize(expected) }
        assertThat(captured.selectCount).describedAs(captured.toString()).isPositive()
        return captured.selectCount
    }

    private fun labels(change: JsonNode): List<String> = change["items"].map { "${it["number"].asText()}/${it["name"].asText()}" }

    /** 루트 품목, 자품목, 둘을 묶은 BOM, 문서. */
    private fun mixedTargets(scope: Scope, tag: String): List<Target> {
        val root = part(scope, "$tag-ROOT")
        val child = part(scope, "$tag-CHILD")
        val bom = write(
            scope, "POST", "/boms",
            mapOf("rootPartId" to root.id, "rootPartRevisionId" to root.revisionId, "usage" to "EBOM"), status = 201,
        )
        val line = mapOf("sortNo" to 1, "childPartId" to child.id, "childPartRevisionId" to child.revisionId, "quantity" to "2", "unit" to "EA")
        write(scope, "PUT", "/boms/${bom["id"].asText()}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to listOf(line)))
        return listOf(root, child, target("BOM", bom), document(scope, "$tag-DOC"))
    }

    private fun part(scope: Scope, number: String): Target =
        target("PART", write(scope, "POST", "/parts", mapOf("number" to number, "name" to "$number 이름", "unit" to "EA"), status = 201))

    private fun document(scope: Scope, number: String): Target =
        target("DOCUMENT", write(scope, "POST", "/documents", mapOf("number" to number, "title" to "$number 이름"), status = 201))

    private fun target(type: String, created: JsonNode) = Target(type, created["id"].asText(), created["latestRevisionId"].asText())

    private fun createEco(scope: Scope, number: String, targets: List<Target>): String {
        val id = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "변경"), status = 201)["id"].asText()
        if (targets.isNotEmpty()) write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to targets.map { it.ecoItem }))
        return id
    }

    private fun submitEco(scope: Scope, id: String): String =
        write(scope, "POST", "/ecos/$id/submit", mapOf("approverIds" to listOf(uid(scope.approver))))["lastApprovalId"].asText()

    private fun releasedEco(scope: Scope, number: String, targets: List<Target>) =
        approve(scope, submitEco(scope, createEco(scope, number, targets)))

    private fun createEcr(scope: Scope, number: String, targets: List<Target>): String {
        val body = mapOf("number" to number, "title" to "요청", "reason" to "사유")
        val id = write(scope, "POST", "/ecrs", body, status = 201)["id"].asText()
        if (targets.isNotEmpty()) write(scope, "PUT", "/ecrs/$id", body - "number" + ("items" to targets.map { it.ecrItem }))
        return id
    }

    private fun approvedEcr(scope: Scope, number: String, targets: List<Target>): String {
        val id = createEcr(scope, number, targets)
        approve(scope, write(scope, "POST", "/ecrs/$id/submit", mapOf("approverIds" to listOf(uid(scope.approver))))["lastApprovalId"].asText())
        return id
    }

    private fun linkEco(scope: Scope, ecrId: String, number: String) {
        write(scope, "POST", "/ecrs/$ecrId/eco", mapOf("number" to number), status = 201)
    }

    private fun approve(scope: Scope, approvalId: String) {
        val decided = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }

    private companion object {
        val TABLES = listOf("pdm_eco", "pdm_eco_item", "pdm_ecn", "pdm_ecr", "pdm_ecr_item", "core_revision")
    }
}
