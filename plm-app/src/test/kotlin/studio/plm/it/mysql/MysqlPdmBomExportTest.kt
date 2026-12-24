package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import studio.plm.it.pdm.bom.BomXlsxReader
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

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

    /**
     * 내보내기가 읽기를 시작한 뒤 다른 연결이 커밋해도 파일에는 시작한 시점의 내용만 담긴다.
     *
     * 다른 연결이 라인 테이블을 쓰기 잠금해 두면 내보내기는 범위와 BOM을 읽은 뒤 라인에서 멈춘다.
     * 그 사이 두 단계의 수량을 바꿔 커밋하고 잠금을 풀어 내보내기를 이어 가게 한다.
     */
    @Test
    fun mysqlPdmBomExportReadsOneSnapshotWhileAnotherConnectionCommits() {
        val tag = shortId()
        val root = part("SR-$tag")
        val assembly = part("SA-$tag")
        val leaf = part("SL-$tag")
        val assemblyBom = bom(assembly, line(leaf, "3"))
        val rootBom = bom(root, line(assembly, "2", assemblyBom.revisionId))
        val pool = Executors.newSingleThreadExecutor()
        val response = try {
            dataSource.connection.use { writer ->
                writer.createStatement().use { sql ->
                    sql.execute("lock tables pdm_bom_line write")
                    try {
                        val export = pool.submit(Callable { download(rootBom.id) })
                        awaitMetadataLockWait()
                        assertThat(export.isDone).isFalse()
                        // 자동 커밋 연결이라 바로 커밋된다.
                        assertThat(writer.autoCommit).isTrue()
                        val ids = "'${rootBom.revisionId}', '${assemblyBom.revisionId}'"
                        assertThat(sql.executeUpdate("update pdm_bom_line set quantity = quantity * 100 where bom_revision_id in ($ids)")).isEqualTo(2)
                        sql.execute("unlock tables")
                        export.get(30, TimeUnit.SECONDS)
                    } finally {
                        sql.execute("unlock tables")
                    }
                }
            }
        } finally {
            pool.shutdownNow()
        }

        assertThat(response.status).isEqualTo(200)
        assertThat(quantities(response)).containsExactly("1" to "1", "2" to "2", "3" to "6")
        assertThat(quantities(download(rootBom.id))).describedAs("커밋된 변경은 다음 내보내기부터 보인다")
            .containsExactly("1" to "1", "200" to "200", "300" to "60000")
    }

    /** 다른 연결이 테이블 잠금을 기다릴 때까지 기다린다. */
    private fun awaitMetadataLockWait() {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (count("select count(*) from information_schema.processlist where state = 'Waiting for table metadata lock'") == 0) {
            check(System.nanoTime() < deadline) { "내보내기가 라인 읽기에서 멈추지 않았습니다." }
            Thread.sleep(20)
        }
    }

    private fun quantities(response: MockHttpServletResponse): List<Pair<String, String>> =
        BomXlsxReader.rows(response.contentAsByteArray).drop(1).map { it[6] to it[7] }
}
