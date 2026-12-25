package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import studio.plm.core.testkit.SqlCaptureResult
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** 라인의 참조를 한 번에 읽는 EBOM과 MBOM 저장. 질의 수는 행 수에 따라 늘지 않고, 먼저 보고하는 오류는 행 순서를 따른다. */
@PdmIntegrationTest
class BomSaveBulkHttpTest : BomTreeDepthFixture() {
    /** 저장할 BOM. MBOM은 새 라인마다 임시 ID가 필요하고 경로가 다르다. */
    private inner class Target(val bom: JsonNode, val root: JsonNode, val mbom: Boolean) {
        val path = "/boms/${bom.id}${if (mbom) "/mbom" else ""}"

        fun body(lines: List<Map<String, Any?>>): Map<String, Any?> {
            if (!mbom) return mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines)
            val identified = lines.mapIndexed { index, line -> if (line["lineKey"] == null) line + ("clientLineId" to "new-$index") else line }
            return mapOf("rootPartRevisionId" to root.revisionId, "lines" to identified, "mappings" to emptyList<Any>())
        }

        fun put(lines: List<Map<String, Any?>>): PdmReply = call("PUT", scope.path + path, scope.editor, scope.version, body(lines))

        fun save(lines: List<Map<String, Any?>>): JsonNode =
            write(scope, "PUT", path, body(lines), scope.editor).let { if (mbom) it["bom"] else it }
    }

    /** 발행한 하위 EBOM을 가진 자품목 [size]개와, 같은 루트의 고칠 수 있는 EBOM과 MBOM. */
    private inner class Sample(size: Int) {
        private val tag = UUID.randomUUID().toString().take(8)
        val root = part("R-$tag")
        val children = List(size) { part("C-$tag-$it") }
        val childBoms = children.map { bom(it) }
        val ebom: Target
        val mbom: Target

        init {
            val source = bom(root)
            release((children + listOf(root)).map { "PART" to it } + (childBoms + listOf(source)).map { "BOM" to it })
            mbom = Target(createMbom(source), root, mbom = true)
            write(scope, "POST", "/boms/${source.id}/revisions", mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId), scope.editor, 201)
            ebom = Target(source, root, mbom = false)
        }

        fun lines(quantity: String = "1") = children.zip(childBoms).mapIndexed { index, (child, childBom) -> line(child, childBom, quantity, index) }
    }

    private data class Rejection(val status: Int, val code: String, val message: String?, val violations: List<Triple<String, String, String>>)

    @Test
    fun `자품목과 하위 BOM이 모두 다른 행이 늘어도 저장의 조회 수는 같고 행마다 자기 참조를 저장한다`() {
        // 순환 검사는 범위의 다른 BOM도 읽으므로 크기마다 새 범위에서 잰다.
        fun selects(size: Int): List<SqlCaptureResult> {
            scope = newScope()
            val sample = Sample(size)
            return listOf(sample.ebom, sample.mbom).map { target ->
                val created = target.save(sample.lines())
                val again = sample.lines("2").zip(created["lines"]) { line, saved -> line + ("lineKey" to saved["lineKey"].asText()) }
                lateinit var saved: JsonNode
                val captured = sql.capture { saved = target.save(again) }
                assertThat(saved["lines"].map { line -> REFERENCES.map { line[it].asText() } })
                    .isEqualTo(again.map { line -> REFERENCES.map { line[it].toString() } })
                captured
            }
        }

        val (small, large) = selects(2) to selects(30)
        assertThat(large.map { it.selectCount }).describedAs("EBOM, MBOM").isEqualTo(small.map { it.selectCount })
    }

    @Test
    fun `여러 행에 오류가 있으면 소속 404 다음에 앞 행의 오류를 먼저 보고한다`() {
        val sample = Sample(2)
        val (a, b) = sample.children
        val (bomA, bomB) = sample.childBoms
        val foreign = foreignAssembly()
        val missing = UUID.randomUUID().toString()

        val good = line(a, bomA)
        val badQuantity = line(a, quantity = "0")
        val wrongRevision = line(a) + ("childPartRevisionId" to b.revisionId)
        val wrongBom = line(a, bomB)
        val unknownKey = line(a) + ("lineKey" to missing)
        val cycle = line(sample.root)

        fun invalid(field: String, violation: String, message: String) =
            Rejection(400, "INVALID_INPUT", null, listOf(Triple(field, violation, message)))
        fun mismatchedPart(index: Int) = invalid("lines[$index].childPartRevisionId", "COMPONENT_MISMATCH", "자품목 개정이 자품목에 속하지 않습니다.")
        fun mismatchedBom(index: Int) = invalid("lines[$index].childBomRevisionId", "COMPONENT_MISMATCH", "하위 BOM의 루트 개정과 자품목 개정이 다릅니다.")
        fun notFound(what: String) = Rejection(404, "NOT_FOUND", "${what} 찾을 수 없습니다.", emptyList())
        fun rejection(reply: PdmReply) = Rejection(
            reply.status,
            reply.json["code"].asText(),
            reply.json["message"].asText().takeIf { reply.status == 404 },
            reply.json["violations"].map { Triple(it["field"].asText(), it["code"].asText(), it["message"].asText()) },
        )

        val both = listOf(
            // 앞 행의 참조 오류가 뒤 행의 형식 오류보다 먼저다.
            listOf(wrongRevision, badQuantity) to mismatchedPart(0),
            listOf(wrongBom, badQuantity) to mismatchedBom(0),
            listOf(wrongRevision, unknownKey) to mismatchedPart(0),
            // 종류가 다른 참조 오류도 행 순서다.
            listOf(wrongBom, wrongRevision) to mismatchedBom(0),
            listOf(good, wrongRevision, wrongBom) to mismatchedPart(1),
            // 앞에서 맞게 쓴 참조를 뒤에서 잘못 써도 뒤 행의 오류다.
            listOf(good, line(b), line(b, bomA)) to mismatchedBom(2),
            // 한 행에서는 형식, 자품목 개정, 하위 BOM 순이다.
            listOf(good, wrongRevision + ("quantity" to "0")) to invalid("lines[1].quantity", "OUT_OF_RANGE", OUT_OF_RANGE_QUANTITY),
            listOf(wrongRevision + ("childBomRevisionId" to bomA.revisionId)) to mismatchedPart(0),
            // 순환은 모든 행의 확인 뒤다.
            listOf(cycle, wrongBom) to mismatchedBom(1),
            // 소속은 행 순서와 관계없이 모든 형식 오류보다 먼저이고 자품목, 자품목 개정, 하위 BOM 순이다.
            listOf(badQuantity, wrongRevision, line(a, foreign.bom)) to notFound("하위 BOM 개정을"),
            listOf(line(a, foreign.bom), line(a) + ("childPartRevisionId" to foreign.part.revisionId)) to notFound("자품목 개정을"),
            listOf(line(a) + ("childPartRevisionId" to missing), line(foreign.part)) to notFound("자품목을"),
        )
        // MBOM을 고정한 EBOM은 용도를 루트 불일치보다 먼저 본다.
        val mbomRevision = sample.mbom.bom
        val ebomOnly = listOf(
            listOf(line(a, mbomRevision), wrongRevision) to
                invalid("lines[0].childBomRevisionId", "COMPONENT_MISMATCH", "EBOM의 하위로는 EBOM만 고정할 수 있습니다."),
            listOf(wrongRevision, line(a, mbomRevision)) to mismatchedPart(0),
        )
        // 하위 EBOM의 발행 여부는 모든 행의 확인 뒤, 순환 앞이다.
        val open = part("O-${missing.take(8)}")
        val unreleased = line(open, bom(open))
        val mbomOnly = listOf(
            listOf(unreleased, wrongRevision) to mismatchedPart(1),
            listOf(cycle, unreleased) to
                invalid("lines[1].childBomRevisionId", "COMPONENT_NOT_RELEASED", "MBOM의 하위로는 이미 발행된 EBOM 개정만 고정할 수 있습니다."),
            listOf(line(a, mbomRevision)) to mismatchedBom(0),
        )
        val targets = listOf(sample.ebom to both + ebomOnly, sample.mbom to both + mbomOnly)
        targets.forEach { (target, _) -> target.save(listOf(good)) }
        val before = targets.map { (target, _) -> get(scope, "/boms/${target.bom.id}") } + get(scope, "/audit")

        targets.forEach { (target, cases) ->
            assertThat(cases.map { (lines, _) -> rejection(target.put(lines)) }).describedAs(target.path).isEqualTo(cases.map { it.second })
        }

        assertThat(targets.map { (target, _) -> get(scope, "/boms/${target.bom.id}") } + get(scope, "/audit")).isEqualTo(before)
    }

    @Test
    fun `다른 범위의 자품목과 개정과 하위 BOM은 어느 행에 있어도 없는 것과 같은 404다`() {
        val sample = Sample(2)
        val foreign = foreignAssembly()
        val missing = UUID.randomUUID().toString()
        val valid = sample.lines()
        val references = mapOf(
            "childPartId" to foreign.part.id,
            "childPartRevisionId" to foreign.part.revisionId,
            "childBomRevisionId" to foreign.bom.revisionId,
        )

        fun answer(reply: PdmReply) = reply.expect(404, "NOT_FOUND").let { listOf(it["message"], it["violations"]) }
        listOf(sample.ebom, sample.mbom).forEach { target ->
            references.forEach { (field, foreignId) ->
                valid.indices.forEach { index ->
                    fun with(id: String) = valid.mapIndexed { at, line -> if (at == index) line + (field to id) else line }
                    assertThat(answer(target.put(with(foreignId)))).describedAs("${target.path} $field $index").isEqualTo(answer(target.put(with(missing))))
                }
            }
            // 품목, 개정, 하위 BOM이 서로 맞는 다른 범위의 한 벌도 마찬가지다.
            answer(target.put(valid + line(foreign.part, foreign.bom)))
            assertThat(get(scope, "/boms/${target.bom.id}")["item"]["lines"]).isEmpty()
        }
    }

    private class Assembly(val part: JsonNode, val bom: JsonNode)

    /** 다른 범위에 만든 품목과 그 BOM. */
    private fun foreignAssembly(): Assembly {
        val home = scope
        scope = newScope()
        val part = part("F")
        return Assembly(part, bom(part)).also { scope = home }
    }

    private fun createMbom(ebom: JsonNode): JsonNode =
        write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)

    private fun release(targets: List<Pair<String, JsonNode>>) {
        val items = targets.map { (type, target) ->
            mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to null, "toRevisionId" to target.revisionId)
        }
        val id = write(scope, "POST", "/ecos", mapOf("number" to "ECO-${UUID.randomUUID().toString().take(8)}", "title" to "변경"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items), scope.editor)
        val approvalId = write(scope, "POST", "/ecos/$id/submit", mapOf("approverIds" to listOf(uid(scope.approver))), scope.editor)["lastApprovalId"].asText()
        val decided = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }

    private companion object {
        val REFERENCES = listOf("sortNo", "childPartId", "childPartRevisionId", "childBomRevisionId")
        const val OUT_OF_RANGE_QUANTITY = "수량은 0보다 커야 합니다."
    }
}
