package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmReply

/** 라인의 참조를 한 번에 읽는 저장의 실제 MySQL 8.0 검증. 조회 수, ID의 대소문자, 먼저 보고하는 오류를 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmBomSaveBulkTest : MysqlPdmFixture() {
    /** 발행한 하위 EBOM을 가진 자품목 [size]개와, 같은 루트의 EBOM 초안과 MBOM. */
    private inner class Sample(size: Int) {
        val tag = shortId()
        val root = part("BR-$tag")
        val children = List(size) { part("BC-$tag-$it") }
        val childBoms = children.map { bom(it) }
        val ebom = bom(root)
        val mbom: JsonNode

        init {
            val items = children.map { ecoItem("PART", it.id, it.revisionId) } + ecoItem("PART", root.id, root.revisionId) +
                childBoms.map { ecoItem("BOM", it.id, it.revisionId) } + ecoItem("BOM", ebom.id, ebom.revisionId)
            val approvalId = submit(eco("ECO-$tag", *items.toTypedArray()), scope.approver)
            scope.version = approve(approvalId, scope.approver).expect(200)["projectVersion"].asLong()
            mbom = write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)
            write(scope, "POST", "/boms/${ebom.id}/revisions", mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId), scope.editor, 201)
        }

        fun lines(quantity: String) = children.zip(childBoms).mapIndexed { index, (child, childBom) -> line(child, quantity, childBom.revisionId, index) }

        fun put(mbomUsage: Boolean, lines: List<Map<String, Any?>>): PdmReply {
            if (!mbomUsage) return call("PUT", "${scope.path}/boms/${ebom.id}", scope.editor, scope.version, bomBody(root, *lines.toTypedArray()))
            val identified = lines.mapIndexed { index, line -> if ("lineKey" in line) line else line + ("clientLineId" to "new-$index") }
            val body = bomBody(root, *identified.toTypedArray()) + ("mappings" to emptyList<Any>())
            return call("PUT", "${scope.path}/boms/${mbom.id}/mbom", scope.editor, scope.version, body)
        }

        fun save(mbomUsage: Boolean, lines: List<Map<String, Any?>>): JsonNode {
            val result = put(mbomUsage, lines).expect(200)["result"]
            scope.version++
            return if (mbomUsage) result["bom"] else result
        }
    }

    @Test
    fun mysqlPdmBomSaveReadsLineReferencesOnceForAnyNumberOfLines() {
        fun selects(size: Int): List<Int> {
            scope = newScope()
            val sample = Sample(size)
            return listOf(false, true).map { mbomUsage ->
                val created = sample.save(mbomUsage, sample.lines("1"))
                val again = sample.lines("2").zip(created["lines"]) { line, saved -> line + ("lineKey" to saved["lineKey"].asText()) }
                val captured = sql.capture {
                    val saved = sample.save(mbomUsage, again)
                    assertThat(saved["lines"].map { it["childPartId"].asText() to it["childBomRevisionId"].asText() })
                        .isEqualTo(sample.children.zip(sample.childBoms) { child, childBom -> child.id to childBom.revisionId })
                }
                captured.selectCount
            }
        }

        assertThat(selects(20)).describedAs("EBOM, MBOM").isEqualTo(selects(2))
    }

    @Test
    fun mysqlPdmBomSaveKeepsScopeCaseAndErrorOrder() {
        val home = scope
        scope = newScope()
        val foreign = part("F-${shortId()}")
        val foreignBom = bom(foreign)
        scope = home
        val sample = Sample(2)
        val (a, b) = sample.children
        val good = line(a, "1", sample.childBoms[0].revisionId)
        val wrongRevision = line(a, "1") + ("childPartRevisionId" to b.revisionId)
        val wrongBom = line(a, "1", sample.childBoms[1].revisionId)
        fun fields(reply: PdmReply) = reply.expect(400, "INVALID_INPUT")["violations"].map { it["field"].asText() }

        listOf(false, true).forEach { mbomUsage ->
            // DB는 대문자 ID도 같은 행으로 찾지만 없는 ID로 거절한다.
            listOf(
                line(foreign, "1"), good + ("childPartRevisionId" to foreign.revisionId), good + ("childBomRevisionId" to foreignBom.revisionId),
                good + ("childPartId" to upper(a.id)), good + ("childPartRevisionId" to upper(a.revisionId)),
                good + ("childBomRevisionId" to upper(sample.childBoms[0].revisionId)),
            ).forEach { sample.put(mbomUsage, listOf(good, it)).expect(404, "NOT_FOUND") }

            assertThat(fields(sample.put(mbomUsage, listOf(wrongRevision, line(a, "0"))))).containsExactly("lines[0].childPartRevisionId")
            assertThat(fields(sample.put(mbomUsage, listOf(good, wrongBom, wrongRevision)))).containsExactly("lines[1].childBomRevisionId")
        }
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }
}
