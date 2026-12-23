package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import studio.plm.it.pdm.bom.BomXlsxReader

/** BOM XLSX 내보내기의 실제 MySQL 8.0 검증. DECIMAL(18,6) 수량의 다단계 누계와 고정 개정, 읽기 전용 트랜잭션을 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmBomExportTest : MysqlPdmFixture() {

    private fun download(bomId: String, query: String = ""): MockHttpServletResponse =
        mvc.perform(get("/api/v1${scope.path}/boms/$bomId/export$query").header("X-Demo-User", scope.viewer)).andReturn().response

    @Test
    fun mysqlPdmBomExportKeepsExactDecimalQuantitiesAcrossThreeLevelsAndPinnedRevision() {
        val tag = shortId()
        val root = part("XR-$tag")
        val assembly = part("XA-$tag")
        val sub = part("XS-$tag")
        val leaf = part("XL-$tag")
        val subBom = bom(sub, line(leaf, "123456789012.123456"))
        val assemblyBom = bom(assembly, line(sub, "0.000003", subBom.revisionId))
        val rootBom = bom(root, line(assembly, "1.500000", assemblyBom.revisionId))
        val before = scope.version
        val auditBefore = count("select count(*) from core_audit_log")

        val response = download(rootBom.id)

        assertThat(response.status).isEqualTo(200)
        val rows = BomXlsxReader.rows(response.contentAsByteArray)
        assertThat(rows.first()).isEqualTo(BomXlsxReader.HEADER)
        assertThat(rows.drop(1).map { listOf(it[0], it[1], it[3], it[5], it[6], it[7], it[10]) }).containsExactly(
            listOf("0", "", "XR-$tag".uppercase(), "A.1", "1", "1", "Y"),
            listOf("1", "XR-$tag".uppercase(), "XA-$tag".uppercase(), "A.1", "1.5", "1.5", "Y"),
            listOf("2", "XA-$tag".uppercase(), "XS-$tag".uppercase(), "A.1", "0.000003", "0.0000045", "Y"),
            listOf("3", "XS-$tag".uppercase(), "XL-$tag".uppercase(), "A.1", "123456789012.123456", "555555.550554555552", "N"),
        )
        assertThat(scope.version).isEqualTo(before)
        assertThat(count("select count(*) from core_audit_log")).isEqualTo(auditBefore)
        assertThat(call("GET", scope.path, scope.viewer).expect(200)["scopeVersion"].asLong()).isEqualTo(before)

        write(scope, "POST", "/boms/${rootBom.id}/revisions", mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to root.revisionId), scope.editor, 201)
        write(scope, "PUT", "/boms/${rootBom.id}", bomBody(root, line(assembly, "2", assemblyBom.revisionId)), scope.editor)

        assertThat(download(rootBom.id, "?revisionId=${rootBom.revisionId}").contentAsByteArray).isEqualTo(response.contentAsByteArray)
        assertThat(BomXlsxReader.rows(download(rootBom.id).contentAsByteArray)[2][6]).isEqualTo("2")
        assertThat(download(rootBom.id, "?revisionId=${upper(rootBom.revisionId)}").status).isEqualTo(404)
    }
}
