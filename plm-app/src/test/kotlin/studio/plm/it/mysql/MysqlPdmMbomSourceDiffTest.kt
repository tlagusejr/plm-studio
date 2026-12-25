package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test

/** 원본 비교의 실제 MySQL 8.0 검증. 발행 순번으로 고르는 최신 발행본과 DECIMAL 수량 비교를 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmMbomSourceDiffTest : MysqlPdmFixture() {
    @Test
    fun mysqlPdmMbomSourceDiffComparesPinnedSourceWithLatestRelease() {
        val tag = shortId()
        val root = part("DR-$tag")
        val leaf = part("DL-$tag")
        val ebom = bom(root, line(leaf, "123456789012.123455"), line(leaf, "2", sortNo = 2))
        release("ECO-$tag", listOf(ecoItem("PART", root.id, root.revisionId), ecoItem("PART", leaf.id, leaf.revisionId), ecoItem("BOM", ebom.id, ebom.revisionId)))
        val mbom = write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)
        val path = "/boms/${mbom.id}/source-diff"
        assertThat(get(scope, path)["item"]["status"].asText()).isEqualTo("NO_NEW_REVISION")

        val body = mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId)
        val next = write(scope, "POST", "/boms/${ebom.id}/revisions", body, scope.editor, 201)
        val changed = line(leaf, "123456789012.123456") + ("lineKey" to ebom["lines"][0]["lineKey"].asText())
        write(scope, "PUT", "/boms/${ebom.id}", bomBody(root, changed))
        release("ECO2-$tag", listOf(mapOf("entityType" to "BOM", "entityId" to ebom.id, "fromRevisionId" to ebom.revisionId, "toRevisionId" to next.revisionId)))

        val item = get(scope, path)["item"]

        assertThat(item["status"].asText()).isEqualTo("CHANGES")
        assertThat(item["target"]["ebomRevisionId"].asText()).isEqualTo(next.revisionId)
        assertThat(item["entries"].map { entry -> entry["kinds"].map { it.asText() } to entry["lineKeys"].map { it.asText() } })
            .containsExactly(
                listOf("QUANTITY_CHANGED") to listOf(mbom["lines"][0]["lineKey"].asText()),
                listOf("REMOVED") to listOf(mbom["lines"][1]["lineKey"].asText()),
            )
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    private fun release(number: String, items: List<Map<String, Any?>>) {
        val approvalId = submit(eco(number, *items.toTypedArray()), scope.approver)
        scope.version = approve(approvalId, scope.approver).expect(200)["projectVersion"].asLong()
    }
}
