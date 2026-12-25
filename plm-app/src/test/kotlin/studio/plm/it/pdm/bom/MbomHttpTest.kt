package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PdmRefs
import java.util.UUID

/** 발행된 EBOM 개정을 원본으로 고정한 MBOM의 HTTP 계약. */
@PdmIntegrationTest
class MbomHttpTest(
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val revisions: RevisionService,
    @Autowired private val tx: TransactionTemplate,
) : BomTreeDepthFixture() {
    /** R이 X(하위 BOM 고정)와 Y 두 행을 쓰고, X는 P를, P는 L을 쓰는 3단 EBOM. 모두 발행했다. */
    private inner class Released {
        val r = part("R")
        val x = part("X")
        val y = part("Y")
        val p = part("P")
        val l = part("L")
        val bomP = bom(p, line(l, quantity = "4"))
        val bomX = bom(x, line(p, bomP, "3"))
        val bomR = bom(r, line(x, bomX, "9", 1), line(y, quantity = "2.5", sortNo = 2), line(y, quantity = "3", sortNo = 3))

        init {
            release(listOf(r, x, y, p, l).map { "PART" to it } + listOf(bomP, bomX, bomR).map { "BOM" to it })
        }
    }

    @Test
    fun `MBOM-01 발행된 EBOM의 직접 행을 새 키로 복사해 1대1로 대응시키고 원본의 새 개정에 영향받지 않는다`() {
        val made = Released()
        val ebom = get(scope, "/boms/${made.bomR.id}")["item"]
        val auditBefore = get(scope, "/audit")["items"].size()

        val created = createMbom(ebom)

        assertThat(created).isEqualTo(get(scope, "/boms/${created.id}")["item"])
        assertThat(created["usage"].asText()).isEqualTo("MBOM")
        assertThat(created["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(created["rootPartRevisionId"]).isEqualTo(ebom["rootPartRevisionId"])
        assertThat(created["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(created["revision"]["revisionLabel"].asText() to created["revision"]["iteration"].asInt()).isEqualTo("A" to 1)
        assertThat(created["source"]).isEqualTo(
            mapper.valueToTree(mapOf("ebomBomId" to ebom.id, "ebomRevisionId" to ebom.revisionId, "revisionLabel" to "A", "iteration" to 1)),
        )
        val copied = created["lines"].toList()
        val original = ebom["lines"].toList()
        assertThat(copied.map(::withoutKey)).isEqualTo(original.map(::withoutKey))
        assertThat(copied.map { it["lineKey"] }).doesNotContainAnyElementsOf(original.map { it["lineKey"] }).doesNotHaveDuplicates()
        assertThat(copied[0]["childBomRevisionId"].asText()).isEqualTo(made.bomX.revisionId)
        assertThat(copied.map { it["childBomUsage"].asText(null) }).containsExactly("EBOM", null, null)
        assertThat(created["lineMappings"].map { it["lineKey"] to it["sourceLineKey"] })
            .isEqualTo(copied.map { it["lineKey"] }.zip(original.map { it["lineKey"] }))
        assertThat(created["unmappedSourceLineKeys"]).isEmpty()
        assertThat(created["unmappedLineKeys"]).isEmpty()
        assertThat(created["quantityComparisons"].map { listOf(it["state"].asText(), it["sourceTotal"].asText(), it["mbomTotal"].asText()) })
            .containsExactly(listOf("EQUAL", "9", "9"), listOf("EQUAL", "2.5", "2.5"), listOf("EQUAL", "3", "3"))
        assertThat(ebom["source"].isNull && ebom["lineMappings"].isNull && ebom["quantityComparisons"].isNull).isTrue()

        val tree = get(scope, "/boms/${created.id}/tree")["item"]["nodes"]
        assertThat(tree.map { it["depth"].asInt() to it["totalQuantity"].asText() }).containsExactly(1 to "9", 2 to "27", 3 to "108", 1 to "2.5", 1 to "3")
        val audit = get(scope, "/audit")["items"]
        assertThat(audit).hasSize(auditBefore + 2) // 개정 생성과 BOM 생성
        val entry = audit.single { it["action"].asText() == "BOM_CREATED" && it["subjectRef"]["entityId"].asText() == created.id }
        assertThat(entry["afterState"].asText()).contains("usage=MBOM", "source=${ebom.id} A.1", "lines=3")

        // 원본의 새 개정을 발행해도 MBOM의 응답은 그대로다.
        val second = revise("BOM", ebom, root = made.r)
        write(scope, "PUT", "/boms/${ebom.id}", mapOf("rootPartRevisionId" to made.r.revisionId, "lines" to listOf(line(made.y, quantity = "7"))), scope.editor)
        release(listOf("BOM" to second), mapOf(ebom.id to ebom))
        assertThat(get(scope, "/boms/${created.id}")["item"]).isEqualTo(created)
        assertThat(get(scope, "/boms/${created.id}/tree")["item"]["nodes"]).isEqualTo(tree)
    }

    @Test
    fun `MBOM-02 발행되지 않은 EBOM과 MBOM은 400이고 없거나 다른 범위의 원본은 404다`() {
        val made = Released()
        val mbom = createMbom(made.bomX)
        val draft = bom(part("D"), line(made.l))
        val home = scope
        scope = newScope()
        val foreign = bom(part("F"))
        scope = home
        val before = state()

        rejected(create(draft), "sourceRevisionId", "COMPONENT_NOT_RELEASED")
        rejected(create(mbom), "sourceBomId", "COMPONENT_MISMATCH")
        create(foreign).expect(404, "NOT_FOUND")
        create(made.bomR.id, made.bomX.revisionId).expect(404, "NOT_FOUND")
        create(made.bomR.id, UUID.randomUUID().toString()).expect(404, "NOT_FOUND")
        create(made.bomR.id.uppercase(), made.bomR.revisionId).expect(404, "NOT_FOUND")
        create(made.bomR, login = scope.viewer).expect(403)
        create(made.bomR, login = scope.approver).expect(403)
        create(made.bomR, login = scope.outsider).expect(403)
        create(made.bomR, version = scope.version - 1).expect(409, "STALE_VERSION")
        // 발행된 개정의 초안 개정을 골라도 원본이 될 수 없다.
        val next = revise("BOM", made.bomR, root = made.r)
        rejected(create(next), "sourceRevisionId", "COMPONENT_NOT_RELEASED")
        assertThat(state().first()).isEqualTo(before.first())
        assertThat(jdbc.queryForObject("select count(*) from pdm_bom_view where scope_id = ? and usage_code = 'MBOM'", Int::class.java, scope.id)).isEqualTo(1)
    }

    @Test
    fun `MBOM-03 같은 루트 품목의 MBOM이 이미 있으면 409이고 아무것도 바뀌지 않는다`() {
        val made = Released()
        createMbom(made.bomR)
        val before = state()

        create(made.bomR).expect(409, "DUPLICATE")

        assertThat(state()).isEqualTo(before)
    }

    @Test
    fun `MBOM-04 복사한 행이 MBOM 순환을 만들면 409이고 같은 품목의 EBOM만으로는 순환이 아니다`() {
        val a = part("A")
        val b = part("B")
        val c = part("C")
        val bomB = bom(b, line(c))
        val bomA = bom(a, line(b, bomB))
        release(listOf(a, b, c).map { "PART" to it } + listOf(bomB, bomA).map { "BOM" to it })
        val mbomB = createMbom(bomB)
        // 행 편집은 #25에서 열리므로 B의 MBOM에 A를 쓰는 행을 직접 넣는다. EBOM은 A→B이지만 서로 다른 용도라 순환이 아니다.
        insertLine(mbomB, a)
        val before = state()

        val rejected = create(bomA).expect(409, "BOM_CYCLE")

        assertThat(rejected["violations"].map { Triple(it["code"].asText(), it["field"].asText(), it["entityId"].asText()) })
            .containsExactly(Triple("COMPONENT_CYCLE", "sourceRevisionId", b.id))
        assertThat(state()).isEqualTo(before)

        // MBOM이 있어도 EBOM의 순환 판정은 EBOM만으로 한다.
        val nextA = revise("BOM", bomA, root = a)
        write(scope, "PUT", "/boms/${nextA.id}", mapOf("rootPartRevisionId" to a.revisionId, "lines" to listOf(line(b, bomB))), scope.editor)
        // A를 고정하지 않은 행이면 B의 MBOM은 A의 EBOM을 펼치지 않으므로 발행할 수 있다.
        release(listOf("BOM" to mbomB))
    }

    @Test
    fun `MBOM이 고정한 EBOM 아래로 루트 품목이 돌아오면 발행을 막는다`() {
        val a = part("A")
        val b = part("B")
        val c = part("C")
        val bomB = bom(b, line(c))
        val bomA = bom(a, line(b, bomB))
        release(listOf(a, b, c).map { "PART" to it } + listOf(bomB, bomA).map { "BOM" to it })
        val mbomB = createMbom(bomB)
        insertLine(mbomB, a, bomA)

        assertThat(blocked(mbomB)).containsExactly("COMPONENT_CYCLE" to a.id)
    }

    @Test
    fun `MBOM끼리 고정한 순환도 막고 공유 하위는 순환이 아니다`() {
        val a = part("A")
        val b = part("B")
        val c = part("C")
        val bomC = bom(c)
        val bomB = bom(b, line(c, bomC))
        val bomA = bom(a, line(b, bomB, sortNo = 1), line(c, bomC, sortNo = 2))
        release(listOf(a, b, c).map { "PART" to it } + listOf(bomC, bomB, bomA).map { "BOM" to it })
        // 같은 C를 두 가지가 함께 쓴다.
        val mbomC = createMbom(bomC)
        val mbomB = createMbom(bomB)
        val mbomA = createMbom(bomA)
        jdbc.update("update pdm_bom_line set child_bom_revision_id = ? where bom_revision_id = ? and child_part_id = ?", mbomC.revisionId, mbomB.revisionId, c.id)
        jdbc.update("update pdm_bom_line set child_bom_revision_id = ? where bom_revision_id = ? and child_part_id = ?", mbomC.revisionId, mbomA.revisionId, c.id)
        release(listOf(mbomC, mbomB, mbomA).map { "BOM" to it })

        assertThat(get(scope, "/boms/${mbomA.id}")["item"]["lines"].map { it["childBomUsage"].asText() }).containsExactly("EBOM", "MBOM")

        val d = part("D")
        val e = part("E")
        val bomE = bom(e)
        val bomD = bom(d, line(e, bomE))
        release(listOf(d, e).map { "PART" to it } + listOf(bomE, bomD).map { "BOM" to it })
        val mbomE = createMbom(bomE)
        val mbomD = createMbom(bomD)
        insertLine(mbomE, d, mbomD)
        assertThat(blocked(mbomE)).contains("COMPONENT_CYCLE" to d.id)
    }

    @Test
    fun `대체된 MBOM 개정을 고정하면 그 아래에서 같은 품목으로 돌아오는 순환도 막는다`() {
        val x = part("X")
        val y = part("Y")
        val top = part("T")
        val boms = listOf(x, y, top).map { bom(it) }
        release(listOf(x, y, top).map { "PART" to it } + boms.map { "BOM" to it })
        val (mbomX, mbomY, mbomT) = boms.map(::createMbom)
        insertLine(mbomX, y)
        val latestX = supersede(mbomX)
        // 고정되지 않은 X의 첫 반복은 Y가 X를 쓰는 것을 막지 않는다.
        insertLine(mbomY, x)
        submit(eco(item("BOM", mbomY)))
        // T는 그 첫 반복을 고정한다.
        insertLine(mbomT, x, mbomX)
        // 하위 개정이 발행되지 않은 것과 별개로 순환을 보고한다.
        assertThat(blocked(mbomT)).contains("COMPONENT_CYCLE" to x.id)

        jdbc.update("update pdm_bom_line set child_bom_revision_id = ? where bom_revision_id = ?", latestX, mbomT.revisionId)
        assertThat(blocked(mbomT)).doesNotContain("COMPONENT_CYCLE" to x.id)
    }

    @Test
    fun `역조회 상한은 고른 용도끼리만 함께 쓴다`() {
        val root = part("R")
        val leaf = part("L")
        val ebom = bom(root, *Array(2_600) { line(leaf, sortNo = it) })
        release(listOf("PART" to root, "PART" to leaf, "BOM" to ebom))
        createMbom(ebom)
        val path = "/parts/${leaf.id}/where-used"

        // MBOM의 2,600단계는 기본 역조회의 상한을 쓰지 않는다.
        assertThat(get(scope, path)["items"]).hasSize(2_600)
        assertThat(get(scope, "$path?usage=MBOM")["items"]).hasSize(2_600)
        rejected(call("GET", "${scope.path}$path?usage=ALL", scope.viewer), "where-used", "OUT_OF_RANGE")
    }

    @Test
    fun `생성 중 마지막 저장이 실패하면 BOM과 개정과 대응과 감사와 버전이 모두 되돌아간다`() {
        val made = Released()
        val before = state()
        jdbc.execute("alter table pdm_mbom_line_map add constraint ck_test_reject check (ebom_revision_id <> '${made.bomR.revisionId}')")
        try {
            assertThat(create(made.bomR).status).isGreaterThanOrEqualTo(400)
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop constraint ck_test_reject")
        }

        assertThat(state()).isEqualTo(before)
        createMbom(made.bomR)
    }

    @Test
    fun `MBOM의 일반 저장은 권한과 버전 다음에 400이고 새 개정은 권한과 버전 다음에 원본과 대응을 복사한다`() {
        val made = Released()
        val mbom = createMbom(made.bomR)
        val put = mapOf("rootPartRevisionId" to made.r.revisionId, "lines" to listOf(line(made.y)))
        val revision = mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to made.r.revisionId)
        val before = state()

        listOf("PUT" to "/boms/${mbom.id}" to put, "POST" to "/boms/${mbom.id}/revisions" to revision).forEach { (target, body) ->
            val (method, path) = target
            fun send(login: String, version: Long) = call(method, scope.path + path, login, version, body)
            send(scope.viewer, scope.version).expect(403)
            send(scope.editor2, scope.version).expect(403)
            send(scope.editor, scope.version - 1).expect(409, "STALE_VERSION")
            if (method == "POST") return@forEach
            rejected(send(scope.editor, scope.version), "usage", "OUT_OF_RANGE")
        }

        assertThat(state()).isEqualTo(before)

        val next = write(scope, "POST", "/boms/${mbom.id}/revisions", revision, scope.editor, 201)
        assertThat(next["revision"]["iteration"].asInt()).isEqualTo(2)
        listOf("source", "lines", "lineMappings").forEach { assertThat(next[it]).describedAs(it).isEqualTo(mbom[it]) }
    }

    @Test
    fun `EBOM은 MBOM을 하위로 고정할 수 없다`() {
        val made = Released()
        val mbomX = createMbom(made.bomX)
        val top = part("T")
        val bomT = bom(top)
        val before = state()

        val reply = call(
            "PUT", "${scope.path}/boms/${bomT.id}", scope.editor, scope.version,
            mapOf("rootPartRevisionId" to top.revisionId, "lines" to listOf(line(made.y), line(made.x, mbomX, sortNo = 2))),
        )

        rejected(reply, "lines[1].childBomRevisionId", "COMPONENT_MISMATCH")
        assertThat(state()).isEqualTo(before)
    }

    @Test
    fun `목록과 역조회는 용도를 생략하면 EBOM만 주고 MBOM이 있어도 결과가 같다`() {
        val made = Released()
        val listBefore = get(scope, "/boms")["items"]
        val usedBefore = get(scope, "/parts/${made.l.id}/where-used")["items"]
        val yBefore = get(scope, "/parts/${made.y.id}/where-used")["items"]
        val mbom = createMbom(made.bomR)

        assertThat(get(scope, "/boms")["items"]).isEqualTo(listBefore)
        assertThat(get(scope, "/boms?usage=EBOM")["items"]).isEqualTo(listBefore)
        assertThat(listBefore.all { it["source"].isNull }).isTrue()
        val mboms = get(scope, "/boms?usage=MBOM")["items"]
        assertThat(mboms.map { it.id }).containsExactly(mbom.id)
        assertThat(mboms.single()["source"]).isEqualTo(mbom["source"])
        val both = get(scope, "/boms?usage=ALL&partId=${made.r.id}")["items"]
        assertThat(both.map { it["usage"].asText() }).containsExactlyInAnyOrder("EBOM", "MBOM")
        rejectedQuery("/boms?usage=XBOM")
        rejectedQuery("/parts/${made.l.id}/where-used?usage=mbom")

        assertThat(get(scope, "/parts/${made.l.id}/where-used")["items"]).isEqualTo(usedBefore)
        assertThat(get(scope, "/parts/${made.y.id}/where-used")["items"]).isEqualTo(yBefore)
        assertThat(usedBefore.map(::steps)).containsExactly(listOf("P EBOM", "X EBOM", "R EBOM"))
        // MBOM은 고정한 EBOM을 거쳐 올라오되 최상위가 MBOM인 경로만 준다.
        val manufacturing = get(scope, "/parts/${made.l.id}/where-used?usage=MBOM")["items"]
        assertThat(manufacturing.map(::steps)).containsExactly(listOf("P EBOM", "X EBOM", "R MBOM"))
        assertThat(get(scope, "/parts/${made.l.id}/where-used?usage=ALL")["items"].toList()).isEqualTo(usedBefore.toList() + manufacturing.toList())
        assertThat(get(scope, "/parts/${made.y.id}/where-used?usage=MBOM")["items"].map(::steps)).containsExactly(listOf("R MBOM"), listOf("R MBOM"))
        assertThat(get(scope, "/parts/${made.r.id}/where-used?usage=MBOM")["items"]).isEmpty()
    }

    @Test
    fun `MBOM을 ECO로 발행하고 ECO와 ECN과 ECR에서 같은 루트의 EBOM과 용도로 구분한다`() {
        val made = Released()
        val mbom = createMbom(made.bomR)
        val nextEbom = revise("BOM", made.bomR, root = made.r)
        val partZ = part("Z")
        val ecoId = eco(item("BOM", nextEbom, made.bomR), item("BOM", mbom), item("PART", partZ))
        val expected = mapOf(nextEbom.id to "EBOM", mbom.id to "MBOM", partZ.id to null)
        fun usages(items: JsonNode) = items.associate { it["entityId"].asText() to it["usage"].asText(null) }

        assertThat(usages(get(scope, "/ecos/$ecoId")["item"]["items"])).isEqualTo(expected)
        approve(submit(ecoId))
        val eco = get(scope, "/ecos/$ecoId")["item"]
        assertThat(usages(eco["items"])).isEqualTo(expected)
        assertThat(usages(get(scope, "/ecns/${eco["ecnId"].asText()}")["item"]["items"])).isEqualTo(expected)
        assertThat(get(scope, "/boms/${mbom.id}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")

        val ecrId = write(scope, "POST", "/ecrs", mapOf("number" to "ECR-1", "title" to "요청", "reason" to "사유"), scope.editor, 201).id
        val targets = listOf("BOM" to nextEbom, "BOM" to mbom, "PART" to partZ)
            .map { (type, target) -> mapOf("entityType" to type, "entityId" to target.id, "revisionId" to target.revisionId) }
        val ecr = write(scope, "PUT", "/ecrs/$ecrId", mapOf("title" to "요청", "reason" to "사유", "items" to targets), scope.editor)
        assertThat(usages(ecr["items"])).isEqualTo(expected)
    }

    @Test
    fun `발행 검사는 원본이 여전히 같은 루트의 발행된 EBOM인지와 하위 EBOM이 이미 발행됐는지 다시 본다`() {
        val made = Released()
        val mbom = createMbom(made.bomR)
        // 같은 ECO에서 함께 발행하는 하위 EBOM은 EBOM 상위에는 되지만 MBOM 하위로는 안 된다.
        val w = part("W")
        val draftW = bom(w)
        insertLine(mbom, w, draftW)
        assertThat(blocked(mbom, item("PART", w), item("BOM", draftW))).containsExactly("COMPONENT_NOT_RELEASED" to draftW.revisionId)
        jdbc.update("delete from pdm_bom_line where bom_revision_id = ? and child_part_id = ?", mbom.revisionId, w.id)

        jdbc.update("delete from pdm_mbom_line_map where mbom_revision_id = ?", mbom.revisionId)
        jdbc.update("update pdm_mbom_source set ebom_revision_id = ? where mbom_revision_id = ?", made.bomX.revisionId, mbom.revisionId)
        assertThat(blocked(mbom)).containsExactly("COMPONENT_MISMATCH" to mbom.id)

        val draft = revise("BOM", made.bomR, root = made.r)
        jdbc.update("update pdm_mbom_source set ebom_revision_id = ? where mbom_revision_id = ?", draft.revisionId, mbom.revisionId)
        assertThat(blocked(mbom)).containsExactly("COMPONENT_NOT_RELEASED" to mbom.id)

        // 행 대응이 없고 수량이 달라도 발행은 막지 않는다.
        jdbc.update("update pdm_mbom_source set ebom_revision_id = ? where mbom_revision_id = ?", made.bomR.revisionId, mbom.revisionId)
        val open = get(scope, "/boms/${mbom.id}")["item"]
        assertThat(open["unmappedLineKeys"].toList()).isEqualTo(open["lines"].map { it["lineKey"] })
        assertThat(open["unmappedSourceLineKeys"].toList()).isEqualTo(get(scope, "/boms/${made.bomR.id}?revisionId=${made.bomR.revisionId}")["item"]["lines"].map { it["lineKey"] })
        release(listOf("BOM" to mbom))
    }

    @Test
    fun `엑셀 파일 이름에 MBOM을 적고 EBOM의 이름은 그대로다`() {
        val made = Released()
        val mbom = createMbom(made.bomR)

        assertThat(exportName(mbom.id)).contains("R_MBOM_A.1")
        assertThat(exportName(made.bomR.id)).contains("R_BOM_A.1")
    }

    @Test
    fun `BOM 깊이가 늘어도 MBOM 생성과 저장의 순환 검사 질의 수는 상수 회수로 유지된다`() {
        fun ebomChainSelects(depth: Int): Pair<Int, Int> {
            scope = newScope()
            val parts = List(depth + 1) { part("DE-$depth-$it") }
            var child: JsonNode? = null
            val eboms = (depth - 1 downTo 0).map { i ->
                bom(parts[i], line(parts[i + 1], child)).also { child = it }
            }.reversed()
            release(parts.map { "PART" to it } + eboms.reversed().map { "BOM" to it })

            lateinit var mbom: JsonNode
            val createSql = sql.capture { mbom = createMbom(eboms.first()) }
            val existingKey = mbom["lines"][0]["lineKey"].asText()
            val sourceKey = eboms.first()["lines"][0]["lineKey"].asText()
            val putBody = mapOf(
                "rootPartRevisionId" to parts.first().revisionId,
                "lines" to listOf(line(parts[1], eboms[1], quantity = "2") + ("lineKey" to existingKey)),
                "mappings" to listOf(mapOf("targetLineKey" to existingKey, "sourceLineKey" to sourceKey)),
            )
            val saveSql = sql.capture { write(scope, "PUT", "/boms/${mbom.id}/mbom", putBody, scope.editor) }

            // 깊은 EBOM 체인 맨 아래 품목의 MBOM이 체인 상위를 고정하면 깊은 경로에서도 순환을 차단한다.
            val leafEbom = bom(parts.last())
            release(listOf("BOM" to leafEbom))
            val leafMbom = createMbom(leafEbom)
            val cyclicBody = mapOf(
                "rootPartRevisionId" to parts.last().revisionId,
                "lines" to listOf(line(parts[1], eboms[1]) + ("clientLineId" to "cycle")),
                "mappings" to emptyList<Any>(),
            )
            val rejected = call("PUT", "${scope.path}/boms/${leafMbom.id}/mbom", scope.editor, scope.version, cyclicBody).expect(409, "BOM_CYCLE")
            assertThat(rejected["violations"].map { it["code"].asText() to it["entityId"].asText() })
                .containsExactly("COMPONENT_CYCLE" to parts[1].id)
            return createSql.selectCount to saveSql.selectCount
        }

        fun supersededMbomChainSelects(depth: Int): Int {
            scope = newScope()
            val parts = List(depth + 2) { part("DM-$depth-$it") }
            val eboms = parts.dropLast(1).map { bom(it) }
            release(parts.map { "PART" to it } + eboms.map { "BOM" to it })
            val mboms = eboms.map(::createMbom)
            for (i in 1..depth) {
                insertLine(mboms[i], parts[i + 1], mboms.getOrNull(i + 1))
                supersede(mboms[i])
            }
            val putBody = mapOf(
                "rootPartRevisionId" to parts[0].revisionId,
                "lines" to listOf(line(parts[1], mboms[1]) + ("clientLineId" to "sub")),
                "mappings" to emptyList<Any>(),
            )
            val captured = sql.capture { write(scope, "PUT", "/boms/${mboms[0].id}/mbom", putBody, scope.editor) }

            // 깊은 대체 MBOM 체인 끝에서 루트로 돌아오는 순환도 그대로 차단한다.
            insertLine(mboms[depth], parts[0])
            val cyclicBody = mapOf(
                "rootPartRevisionId" to parts[0].revisionId,
                "lines" to listOf(line(parts[1], mboms[1]) + ("clientLineId" to "cycle")),
                "mappings" to emptyList<Any>(),
            )
            val rejected = call("PUT", "${scope.path}/boms/${mboms[0].id}/mbom", scope.editor, scope.version, cyclicBody).expect(409, "BOM_CYCLE")
            assertThat(rejected["violations"].map { it["code"].asText() to it["entityId"].asText() })
                .containsExactly("COMPONENT_CYCLE" to parts[1].id)
            return captured.selectCount
        }

        assertThat(ebomChainSelects(8)).describedAs("EBOM 체인 깊이 3→8 (생성, 저장)").isEqualTo(ebomChainSelects(3))
        assertThat(supersededMbomChainSelects(8)).describedAs("대체 MBOM 체인 깊이 3→8 (저장)").isEqualTo(supersededMbomChainSelects(3))
    }

    private fun exportName(bomId: String): String =
        mvc.perform(MockMvcRequestBuilders.get("/api/v1${scope.path}/boms/$bomId/export").header("X-Demo-User", scope.viewer))
            .andReturn().response.getHeader("Content-Disposition")!!

    private fun create(ebom: JsonNode, login: String = scope.editor, version: Long = scope.version) = create(ebom.id, ebom.revisionId, login, version)

    private fun create(bomId: String, revisionId: String, login: String = scope.editor, version: Long = scope.version): PdmReply =
        call("POST", "${scope.path}/boms/mbom", login, version, mapOf("sourceBomId" to bomId, "sourceRevisionId" to revisionId))

    private fun createMbom(ebom: JsonNode): JsonNode =
        write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)

    private fun rejected(reply: PdmReply, field: String, code: String) {
        val error = reply.expect(400, "INVALID_INPUT")
        assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly(code to field)
    }

    private fun rejectedQuery(suffix: String) {
        call("GET", scope.path + suffix, scope.viewer).expect(400, "INVALID_INPUT")
    }

    private fun withoutKey(line: JsonNode) = line.fields().asSequence().filter { it.key != "lineKey" }.associate { it.key to it.value }

    /** 경로를 아래부터 "루트 품번 용도"로 적는다. */
    private fun steps(path: JsonNode) = path["steps"].map { "${it["rootPartNumber"].asText()} ${it["usage"].asText()}" }

    /** 버전, 감사, BOM 관련 테이블의 행 수와 초안 라인. */
    private fun state(): List<Any?> = listOf(
        "pdm_bom_view", "pdm_bom_revision", "pdm_bom_line", "pdm_mbom_source", "pdm_mbom_line_map", "core_revision", "core_audit_log",
    ).map { jdbc.queryForObject("select count(*) from $it", Int::class.java) } + get(scope, "/boms?usage=ALL")

    /** MBOM 편집 API가 없으므로 라인을 직접 넣는다. */
    private fun insertLine(mbom: JsonNode, child: JsonNode, childBom: JsonNode? = null) {
        jdbc.update(
            "insert into pdm_bom_line (id, bom_revision_id, line_key, sort_no, child_part_id, child_part_revision_id, child_bom_revision_id, " +
                "quantity, unit, version, created_at, updated_at) select ?, id, ?, 99, ?, ?, ?, 1, 'EA', 0, created_at, updated_at from pdm_bom_revision where id = ?",
            UUID.randomUUID().toString(), UUID.randomUUID().toString(), child.id, child.revisionId, childBom?.revisionId, mbom.revisionId,
        )
    }

    /** MBOM의 새 반복 API가 없으므로 라인 없는 다음 반복을 직접 만들고 그 개정 ID를 돌려준다. */
    private fun supersede(mbom: JsonNode): String {
        val next = tx.execute {
            val owner = PdmRefs.ref(PdmRefs.BOM, mbom.id)
            val actor = users.findActiveActor(scope.editor)!!
            revisions.create(CreateRevisionCommand(owner, PdmRefs.scope(scope.id), null, null, actor, RevisionChange.NEW_ITERATION)).id
        }!!
        jdbc.update(
            "insert into pdm_bom_revision (id, bom_id, root_part_id, root_part_revision_id, version, created_at, updated_at) " +
                "select ?, bom_id, root_part_id, root_part_revision_id, 0, created_at, updated_at from pdm_bom_revision where id = ?",
            next, mbom.revisionId,
        )
        return next
    }

    private fun item(type: String, target: JsonNode, from: JsonNode? = null) =
        mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to from?.revisionId, "toRevisionId" to target.revisionId)

    private fun eco(vararg items: Map<String, Any?>): String {
        val id = write(scope, "POST", "/ecos", mapOf("number" to "ECO-${UUID.randomUUID().toString().take(8)}", "title" to "변경"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items.toList()), scope.editor)
        return id
    }

    private fun approvers() = mapOf("approverIds" to listOf(uid(scope.approver)))

    private fun submit(ecoId: String): String = write(scope, "POST", "/ecos/$ecoId/submit", approvers(), scope.editor)["lastApprovalId"].asText()

    private fun approve(approvalId: String) {
        val decided = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }

    /** 상신이 막힌 이유. */
    private fun blocked(mbom: JsonNode, vararg others: Map<String, Any?>): List<Pair<String, String>> {
        val ecoId = eco(item("BOM", mbom), *others)
        return call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, scope.version, approvers()).expect(409, "RELEASE_BLOCKED")["violations"]
            .map { it["code"].asText() to it["entityId"].asText() }
    }

    /** [previous]는 대상 ID → 직전 발행본이다. */
    private fun release(targets: List<Pair<String, JsonNode>>, previous: Map<String, JsonNode> = emptyMap()) =
        approve(submit(eco(*targets.map { (type, target) -> item(type, target, previous[target.id]) }.toTypedArray())))

    private fun revise(type: String, released: JsonNode, root: JsonNode): JsonNode {
        val body = mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId)
        return write(scope, "POST", "/${if (type == "BOM") "boms" else "parts"}/${released.id}/revisions", body, scope.editor, 201)
    }
}
