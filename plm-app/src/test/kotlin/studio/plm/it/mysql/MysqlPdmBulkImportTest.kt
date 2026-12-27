package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.mock.web.MockMultipartFile
import studio.plm.core.testkit.SqlCaptureResult
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.bom.PdmBomLineRepository
import studio.plm.pdm.testkit.ImportWorkbook
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.system.measureTimeMillis

/** 품목·EBOM 엑셀 일괄 등록의 실제 MySQL 8.0 검증. 최대 행 수, 전체 롤백, 동시 반영과 화면 편집의 겹침을 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmBulkImportTest : MysqlPdmFixture() {
    @Autowired lateinit var bomLines: PdmBomLineRepository

    private fun commit(bytes: ByteArray, version: Long = scope.version): PdmReply {
        val hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
        return upload(
            "${scope.path}/import/commit", scope.editor, version, MockMultipartFile("file", bytes), mapOf("previewSha256" to hash, "confirmUpdates" to "true"),
        )
    }

    private fun partRow(number: String, name: String) = listOf(number, name, null, "EA")

    private fun partCount() = count("select count(*) from pdm_part where scope_id = ?", scope.id)

    private fun lineCount() = count(
        "select count(*) from pdm_bom_line l join pdm_bom_revision r on r.id = l.bom_revision_id join pdm_bom_view b on b.id = r.bom_id where b.scope_id = ?",
        scope.id,
    )

    private fun auditCount() = count("select count(*) from core_audit_log where scope_id = ?", scope.id)

    /** 시간은 환경마다 달라 합격 기준으로 쓰지 않고 남기기만 한다. Gradle이 가리지 않도록 표준 출력에 직접 쓴다. */
    private fun record(label: String, elapsedMs: Long, captured: SqlCaptureResult) {
        val line = "[bulk-import-2000] $label: ${elapsedMs}ms, SQL ${captured.statements.size}" +
            " (select ${captured.selectCount}, insert ${captured.insertCount}, update ${captured.updateCount})\n"
        print(line)
        FileOutputStream(FileDescriptor.out).apply { write(line.toByteArray()) }.flush()
    }

    private fun measuredCommit(label: String, workbook: ImportWorkbook): Pair<JsonNode, SqlCaptureResult> {
        val bytes = workbook.bytes()
        lateinit var preview: JsonNode
        lateinit var previewSql: SqlCaptureResult
        val previewMs = measureTimeMillis {
            previewSql = sql.capture { preview = upload("${scope.path}/import/preview", scope.editor, null, MockMultipartFile("file", bytes)).expect(200) }
        }
        assertThat(preview["valid"].asBoolean()).isTrue()
        assertThat(preview["rows"].size()).isEqualTo(2000)
        record("$label 미리보기", previewMs, previewSql)

        lateinit var result: JsonNode
        lateinit var captured: SqlCaptureResult
        val elapsed = measureTimeMillis { captured = sql.capture { result = commit(bytes).expect(200) } }
        record("$label 반영", elapsed, captured)
        scope.version++
        assertThat(result["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        return result["summary"] to captured
    }

    @Test
    fun mysqlPdmBulkImportCommitsTwoThousandRows() {
        fun rows(name: String, quantity: String) = ImportWorkbook(
            parts = List(1000) { partRow("P-$it", name) },
            bom = List(1000) { listOf("P-${it / 10}", "P-${100 + it % 900}", quantity, "EA") },
        )

        val (created, _) = measuredCommit("신규 품목 1,000+라인 1,000(BOM 100)", rows("이름", "1"))
        assertThat(listOf("parts", "boms", "lines").map { created[it]["created"].asInt() }).containsExactly(1000, 100, 1000)
        assertThat(partCount() to lineCount()).isEqualTo(1000 to 1000)

        val (updated, captured) = measuredCommit("변경 품목 1,000+라인 1,000(BOM 100)", rows("새 이름", "2.5"))
        assertThat(listOf("parts", "boms", "lines").map { updated[it]["updated"].asInt() }).containsExactly(1000, 100, 1000)
        // 기존 자료를 행마다 읽지 않는다.
        assertThat(captured.selectCount).isLessThan(100)
        assertThat(partCount() to lineCount()).isEqualTo(1000 to 1000)
        assertThat(count("select count(*) from pdm_part_revision r join pdm_part p on p.id = r.part_id where p.scope_id = ? and r.name = '새 이름'", scope.id)).isEqualTo(1000)

        scope = newScope()
        try {
            measuredCommit("신규 품목 1,001+한 줄로 이어진 BOM 999", ImportWorkbook(List(1001) { partRow("P-$it", "이름") }, List(999) { listOf("P-$it", "P-${it + 1}", "1", "EA") }))
            assertThat(partCount() to lineCount()).isEqualTo(1001 to 999)
            val chain = get(scope, "/boms")["items"].associate { it["rootPartNumber"].asText() to it.id }
            assertThat(chain).hasSize(999)
            val root = "/boms/${chain.getValue("P-0")}"
            assertThat(get(scope, root)["item"]["lines"].single()["childPartNumber"].asText()).isEqualTo("P-1")
            val violation = call("GET", "${scope.path}$root/tree", scope.viewer).expect(400, "INVALID_INPUT")["violations"].single()
            assertThat(violation["field"].asText() to violation["code"].asText()).isEqualTo("tree" to "OUT_OF_RANGE")
            assertThat(violation["message"].asText()).contains("레벨", "100")
            val nodes = get(scope, "/boms/${chain.getValue("P-899")}/tree")["item"]["nodes"]
            assertThat(nodes.last()["depth"].asInt()).isEqualTo(100)
        } finally {
            // 실제 커밋과 재조회를 마친 뒤 전 범위 깊이 검사에 이 전용 체인이 남지 않게 한다.
            val ids = bomLines.findAllInScope(scope.id, BomUsage.EBOM).map { it.id }
            bomLines.deleteAllByIdInBatch(ids)
            assertThat(lineCount()).isZero()
        }
        scope = newScope()
        measuredCommit("신규 품목 2,000", ImportWorkbook(List(2000) { partRow("P-$it", "이름") }))
    }

    @Test
    fun mysqlPdmBulkImportLastRowFailureRollsBackEverything() {
        val existing = part("P-0")
        val before = Triple(partCount(), lineCount(), auditCount())
        fun assertNothingSaved() {
            assertThat(Triple(partCount(), lineCount(), auditCount())).isEqualTo(before)
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(get(scope, "/parts/${existing.id}")["item"]["name"].asText()).isEqualTo("품목 P-0")
        }
        val parts = List(1000) { partRow("P-$it", "새 이름") }
        val lines = List(1000) { listOf("P-${it / 10}", "P-${100 + it % 900}", if (it == 999) "0" else "1", "EA") }
        val violations = commit(ImportWorkbook(parts, lines).bytes()).expect(400, "INVALID_INPUT")["violations"]
        assertThat(violations.map { it["field"].asText() }).containsExactly("BOM!1001:수량")
        assertNothingSaved()

        // 검사를 모두 통과하고 마지막 품목을 저장할 때 실패해도 앞에서 저장한 행이 남지 않는다.
        val valid = ImportWorkbook(parts).bytes()
        MysqlLockWait.holdingConnection(dataSource) { holder ->
            // 범위 행을 잠그지 않고 마지막 품번의 자리만 잡는다.
            holder.createStatement().use { it.execute("SET SESSION foreign_key_checks = 0") }
            try {
                holder.prepareStatement("insert into pdm_part (id, scope_id, number, owner_id, version, created_at, updated_at) values (?, ?, 'P-999', ?, 0, now(6), now(6))").use {
                    it.setString(1, UUID.randomUUID().toString())
                    it.setString(2, scope.id)
                    it.setString(3, uid(scope.editor))
                    it.executeUpdate()
                }
                val captured = sql.capture { commit(valid).expect(409, "LOCK_CONFLICT") }
                assertThat(captured.insertCount).isGreaterThan(998)
            } finally {
                holder.createStatement().use { it.execute("SET SESSION foreign_key_checks = 1") }
            }
        }
        assertNothingSaved()
        commit(valid).expect(200)
        assertThat(partCount()).isEqualTo(1000)
    }

    @Test
    fun mysqlPdmBulkImportSameVersionCommitsOnlyOnce() {
        val files = List(4) { index -> ImportWorkbook(List(50) { partRow("P-$index-$it", "이름") }).bytes() }
        val barrier = CyclicBarrier(files.size)
        val executor = Executors.newFixedThreadPool(files.size)
        val replies = try {
            files.map { bytes ->
                executor.submit(
                    Callable {
                        barrier.await(10, TimeUnit.SECONDS)
                        commit(bytes)
                    },
                )
            }.map { it.get(60, TimeUnit.SECONDS) }
        } finally {
            executor.shutdownNow()
        }

        assertThat(replies.map { it.status }).containsExactlyInAnyOrder(200, 409, 409, 409)
        replies.filter { it.status == 409 }.forEach { it.expect(409, "STALE_VERSION") }
        val winner = replies.indexOfFirst { it.status == 200 }
        assertThat(partCount()).isEqualTo(50)
        assertThat(count("select count(*) from pdm_part where scope_id = ? and number like ?", scope.id, "P-$winner-%")).isEqualTo(50)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
    }

    @Test
    fun mysqlPdmBulkImportAndScreenEditLetOnlyTheFirstWin() {
        listOf(true, false).forEach { importFirst ->
            scope = newScope()
            val target = part("P-1")
            val bytes = ImportWorkbook(listOf(partRow("P-1", "엑셀"))).bytes()
            val version = scope.version
            val import = { commit(bytes, version) }
            val screen = { call("PUT", "${scope.path}/parts/${target.id}", scope.editor, version, mapOf("name" to "화면", "unit" to "EA")) }

            val (first, second) = MysqlLockWait.runInLockOrder(
                dataSource, sql, "pdm_part", target.id,
                first = if (importFirst) import else screen,
                second = if (importFirst) screen else import,
            )

            first.expect(200)
            second.expect(409, "STALE_VERSION")
            assertThat(get(scope, "/parts/${target.id}")["item"]["name"].asText()).isEqualTo(if (importFirst) "엑셀" else "화면")
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version + 1)
        }
    }
}
