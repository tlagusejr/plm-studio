package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request
import studio.plm.pdm.shared.PdmVaultProperties
import java.sql.Connection
import java.sql.SQLException
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** PDM 핵심 업무의 실제 MySQL 8.0 검증. 잠금·유니크 경합, BOM 전개와 역조회, ECO 일괄 발행, 문서 조회를 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmCoreTest(@Autowired private val vault: PdmVaultProperties) : MysqlPdmFixture() {

    /** 오류 [code]와 함께 실제로 발생한 MySQL 오류 번호를 남긴다. */
    private class Outcome(val status: Int, val code: String?, val mysqlErrors: List<Int>, val millis: Long)

    private fun attempt(method: String, path: String, login: String, version: Long?, body: Any): Outcome {
        val builder = request(HttpMethod.valueOf(method), "/api/v1$path").header("X-Demo-User", login)
            .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body))
        version?.let { builder.header("If-Match", "\"$it\"") }
        val began = System.nanoTime()
        val result = mvc.perform(builder).andReturn()
        val millis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - began)
        // 성공 본문의 code는 범위 코드이므로 오류일 때만 읽는다.
        val code = if (result.response.status < 400) null else mapper.readTree(result.response.contentAsByteArray)["code"].asText()
        val errors = generateSequence<Throwable>(result.resolvedException) { it.cause }.take(20).filterIsInstance<SQLException>().map { it.errorCode }
        return Outcome(result.response.status, code, errors.toList(), millis)
    }

    // ---- 동시성과 잠금 ----

    @Test
    fun mysqlPdmSameVersionConcurrentWrites() {
        val target = part("RACE-PART")
        repeat(5) { round ->
            val names = listOf("첫째 $round", "둘째 $round")
            fun put(name: String) = call("PUT", "${scope.path}/parts/${target.id}", scope.editor, scope.version, mapOf("name" to name, "unit" to "EA"))
            val results = race({ put(names[0]) }, { put(names[1]) })

            assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
            assertThat(results.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
            val winner = names[results.indexOfFirst { it.status == 200 }]
            assertThat(get(scope, "/parts/${target.id}")["item"]["name"].asText()).isEqualTo(winner)
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
            scope.version++
        }
        assertThat(get(scope, "/audit")["items"].count { it["action"].asText() == "PART_UPDATED" }).isEqualTo(5)
    }

    @Test
    fun mysqlPdmConcurrentFinalApprovalIssuesSingleEcn() {
        val target = part("FINAL-PART")
        val ecoId = eco("ECO-FINAL", ecoItem("PART", target.id, target.revisionId))
        val approvalId = submit(ecoId, scope.approver, scope.approver2)
        scope.version = approve(approvalId, scope.approver).expect(200)["projectVersion"].asLong()
        assertThat(get(scope, "/ecns")["items"]).isEmpty()

        val results = race({ approve(approvalId, scope.approver2) }, { approve(approvalId, scope.approver2) })

        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        assertThat(results.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(count("select count(*) from pdm_ecn where eco_id = ?", ecoId)).isEqualTo(1)
        val released = get(scope, "/ecos/$ecoId")["item"]
        assertThat(released["status"].asText()).isEqualTo("RELEASED")
        assertThat(released["ecnId"].asText()).isEqualTo(get(scope, "/ecns")["items"].single()["id"].asText())
        assertThat(get(scope, "/parts/${target.id}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/audit")["items"].count { it["action"].asText() == "PDM_ECN_ISSUED" }).isEqualTo(1)
        approve(approvalId, scope.approver2).expect(409, "INVALID_TRANSITION")
    }

    @Test
    fun mysqlPdmScopeLockTimeoutIsLockConflict() {
        val target = part("LOCK-PART")
        val history = get(scope, "/audit")
        fun rename() = attempt("PUT", "${scope.path}/parts/${target.id}", scope.editor, scope.version, mapOf("name" to "잠금 뒤", "unit" to "EA"))

        holding({ it.lockScopeRow() }) {
            val waited = rename()
            assertThat(waited.status to waited.code).isEqualTo(409 to "LOCK_CONFLICT")
            assertThat(waited.mysqlErrors).contains(LOCK_WAIT_TIMEOUT)
            assertThat(waited.millis).isBetween(4_000, 20_000)
        }

        assertThat(get(scope, "/parts/${target.id}")["item"]["name"].asText()).isEqualTo(target["name"].asText())
        assertThat(get(scope, "/audit")).isEqualTo(history)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(rename().status).isEqualTo(200)
    }

    // ---- 유니크 경합 ----

    @Test
    fun mysqlPdmCodeAndNumberConcurrentCreation() {
        val code = "race-${shortId()}"
        fun createScope(value: String) = attempt("POST", "/pdm/scopes", scope.manager, null, mapOf("code" to value, "name" to "경합"))
        val scopes = race({ createScope(code) }, { createScope(code.uppercase()) })
        assertThat(scopes.map { it.status to it.code }).containsExactlyInAnyOrder(201 to null, 409 to "DUPLICATE")
        assertThat(count("select count(*) from pdm_scope where code = ?", code.uppercase())).isEqualTo(1)

        // 같은 범위의 품목 생성은 범위 잠금에서 줄을 서므로 늦은 쪽은 버전에서, 새 버전으로 다시 보내면 중복에서 걸린다.
        fun createPart(number: String) =
            attempt("POST", "${scope.path}/parts", scope.editor, scope.version, mapOf("number" to number, "name" to "경합", "unit" to "EA"))
        val parts = race({ createPart("race-part") }, { createPart("RACE-PART") })
        assertThat(parts.map { it.status to it.code }).containsExactlyInAnyOrder(201 to null, 409 to "STALE_VERSION")
        scope.version++
        val retried = createPart("RACE-PART")
        assertThat(retried.status to retried.code).isEqualTo(409 to "DUPLICATE")
        assertThat(count("select count(*) from pdm_part where scope_id = ?", scope.id)).isEqualTo(1)
    }

    /** 사전 중복 확인을 통과한 뒤 유니크 인덱스에서 만나는 경합을 매번 같은 순서로 만든다. */
    @Test
    fun mysqlPdmScopeCodeUniqueViolationIsDuplicate() {
        val code = "UNIQ-${shortId().uppercase()}"
        val lost = loseInsertRace("pdm_scope", { it.insertScope(code) }) {
            attempt("POST", "/pdm/scopes", scope.manager, null, mapOf("code" to code, "name" to "경합"))
        }

        assertThat(lost.status to lost.code).isEqualTo(409 to "DUPLICATE")
        assertThat(lost.mysqlErrors).contains(DUPLICATE_ENTRY)
        assertThat(count("select count(*) from pdm_scope where code = ?", code)).isEqualTo(1)
    }

    /** 품번은 범위 잠금이 먼저 막는다. 잠금 규약 밖의 쓰기를 넣어 유니크 제약이 마지막 방어선인지 확인한다. */
    @Test
    fun mysqlPdmPartNumberUniqueViolationIsDuplicate() {
        val lost = loseInsertRace("pdm_part", { it.insertPartWithoutParentLock("UNIQ-PART") }) {
            attempt("POST", "${scope.path}/parts", scope.editor, scope.version, mapOf("number" to "uniq-part", "name" to "경합", "unit" to "EA"))
        }

        assertThat(lost.status to lost.code).isEqualTo(409 to "DUPLICATE")
        assertThat(lost.mysqlErrors).contains(DUPLICATE_ENTRY)
        assertThat(count("select count(*) from pdm_part where scope_id = ? and number = ?", scope.id, "UNIQ-PART")).isEqualTo(1)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        part("AFTER-UNIQ")
    }

    // ---- 업무 조회 ----

    @Test
    fun mysqlPdmMultiLevelBomTreeWhereUsedAndDiff() {
        val (top, mid, sub, leaf) = listOf("L1-TOP", "L2-MID", "L3-SUB", "L4-LEAF").map { part(it) }
        val subBom = bom(sub, line(leaf, "0.5"))
        val midBom = bom(mid, line(sub, "3", subBom.revisionId, 1), line(leaf, "1.25", sortNo = 2))
        val topBom = bom(top, line(mid, "2", midBom.revisionId))

        val nodes = get(scope, "/boms/${topBom.id}/tree")["item"]["nodes"]
        assertThat(nodes.map { Triple(it["depth"].asInt(), it["line"]["childPartNumber"].asText(), it["totalQuantity"].asText()) }).containsExactly(
            Triple(1, "L2-MID", "2"), Triple(2, "L3-SUB", "6"), Triple(3, "L4-LEAF", "3"), Triple(2, "L4-LEAF", "2.5"),
        )
        val paths = get(scope, "/parts/${leaf.id}/where-used")["items"].map { path -> path["steps"].map { it["rootPartNumber"].asText() } }
        assertThat(paths).containsExactlyInAnyOrder(listOf("L3-SUB", "L2-MID", "L1-TOP"), listOf("L2-MID", "L1-TOP"))
        assertThat(get(scope, "/boms")["items"].map { it["rootPartNumber"].asText() }).containsExactly("L1-TOP", "L2-MID", "L3-SUB")
        assertThat(get(scope, "/boms?partId=${mid.id}")["items"].single()["id"].asText()).isEqualTo(midBom.id)

        call("PUT", "${scope.path}/boms/${subBom.id}", scope.editor, scope.version, bomBody(sub, line(top, "1"))).expect(409, "BOM_CYCLE")

        val next = write(
            scope, "POST", "/boms/${midBom.id}/revisions",
            mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to mid.revisionId), scope.editor, 201,
        )
        val kept = next["lines"].map { it["lineKey"].asText() }
        assertThat(kept).isEqualTo(midBom["lines"].map { it["lineKey"].asText() })
        val added = part("L5-NEW")
        write(
            scope, "PUT", "/boms/${midBom.id}",
            bomBody(mid, line(sub, "4", subBom.revisionId) + ("lineKey" to kept[0]), line(added, "7", sortNo = 3)), scope.editor,
        )
        val diff = get(scope, "/boms/${midBom.id}/diff?fromRevisionId=${midBom.revisionId}&toRevisionId=${next.revisionId}")["item"]["entries"]
        assertThat(diff.flatMap { entry -> entry["kinds"].map { it.asText() } }).containsExactlyInAnyOrder("QUANTITY_CHANGED", "ADDED", "REMOVED")
        assertThat(get(scope, "/boms/${midBom.id}/revisions")["items"]).hasSize(2)
        // 상위가 고정한 이전 개정은 새 반복과 무관하게 그대로 전개된다.
        assertThat(get(scope, "/boms/${topBom.id}/tree")["item"]["nodes"]).isEqualTo(nodes)
    }

    @Test
    fun mysqlPdmMixedEcoReleasesTogetherWithSingleEcn() {
        val root = part("MIX-ROOT")
        val child = part("MIX-CHILD")
        val rootBom = bom(root, line(child, "2"))
        val documentId = storedDocument("MIX-DOC")
        val documentRevision = get(scope, "/documents/$documentId")["item"].revisionId
        val bomItem = ecoItem("BOM", rootBom.id, rootBom.revisionId)
        val all = arrayOf(
            ecoItem("PART", root.id, root.revisionId), ecoItem("PART", child.id, child.revisionId), bomItem, ecoItem("DOCUMENT", documentId, documentRevision),
        )
        fun states() = listOf("/parts/${root.id}", "/parts/${child.id}", "/boms/${rootBom.id}", "/documents/$documentId")
            .map { get(scope, it)["item"]["revision"]["state"].asText() }

        // 하위 개정이 빠진 ECO는 상신에서 막히고, 대상을 통째로 교체한 뒤 상신된다.
        val ecoId = eco("ECO-MIX", bomItem)
        call("POST", "${scope.path}/ecos/$ecoId/submit", scope.editor, scope.version, approversOf(scope.approver)).expect(409, "RELEASE_BLOCKED")
        write(scope, "PUT", "/ecos/$ecoId", mapOf("title" to "혼합 변경", "items" to all.toList()), scope.editor)
        val firstApproval = submit(ecoId, scope.approver, scope.approver2)
        assertThat(states()).containsOnly("IN_REVIEW")

        // 반려하면 모두 작성 중으로 돌아오고 다시 상신할 수 있다.
        scope.version = call("POST", "/approvals/$firstApproval/reject", scope.approver, scope.version, mapOf("comment" to "보완"))
            .expect(200)["projectVersion"].asLong()
        assertThat(states()).containsOnly("IN_WORK")
        val approvalId = submit(ecoId, scope.approver, scope.approver2)
        assertThat(call("GET", "/approvals?box=mine", scope.approver).expect(200)["items"].map { it["id"].asText() }).containsExactly(approvalId)
        scope.version = approve(approvalId, scope.approver).expect(200)["projectVersion"].asLong()
        assertThat(states()).containsOnly("IN_REVIEW")
        assertThat(get(scope, "/ecns")["items"]).isEmpty()
        assertThat(call("GET", "/approvals?box=mine", scope.approver2).expect(200)["items"].map { it["id"].asText() }).containsExactly(approvalId)
        scope.version = approve(approvalId, scope.approver2).expect(200)["projectVersion"].asLong()

        assertThat(states()).containsOnly("RELEASED")
        val ecn = get(scope, "/ecns")["items"].single()
        assertThat(ecn["number"].asText()).isEqualTo("ECN-ECO-MIX")
        assertThat(ecn["ecoId"].asText()).isEqualTo(ecoId)
        assertThat(ecn["items"].map { it["entityId"].asText() }).containsExactlyInAnyOrder(root.id, child.id, rootBom.id, documentId)
        assertThat(get(scope, "/ecns/${ecn["id"].asText()}")["item"]).isEqualTo(ecn)
        assertThat(get(scope, "/ecos")["items"].single()["ecnId"].asText()).isEqualTo(ecn["id"].asText())
    }

    @Test
    fun mysqlPdmDocumentQueriesWorkWhileVaultStaysDisabled() {
        assertThat(vault.enabled).isFalse()
        val first = storedDocument("DOC-B", "Assembly Guide")
        val second = storedDocument("DOC-A", "검사 기준서")

        assertThat(get(scope, "/documents")["items"].map { it["number"].asText() }).containsExactly("DOC-A", "DOC-B")
        assertThat(get(scope, "/documents?q=assembly")["items"].single()["id"].asText()).isEqualTo(first)
        assertThat(get(scope, "/documents?q=doc-a")["items"].single()["id"].asText()).isEqualTo(second)
        val detail = get(scope, "/documents/$first")["item"]
        assertThat(detail["title"].asText()).isEqualTo("Assembly Guide")
        assertThat(detail["file"]["fileName"].asText()).isEqualTo("DOC-B.txt")
        assertThat(detail["checkout"].isNull).isTrue()
        assertThat(get(scope, "/documents/$first?revisionId=${detail.revisionId}")["item"]).isEqualTo(detail)
        assertThat(get(scope, "/documents/$first/revisions")["items"].single()["revision"]).isEqualTo(detail["revision"])

        // 저장소가 꺼진 계약: 쓰기와 다운로드는 404이고 아무것도 바뀌지 않는다.
        val path = "${scope.path}/documents"
        call("POST", path, scope.editor, scope.version, mapOf("number" to "DOC-C", "title" to "거절")).expect(404, "NOT_FOUND")
        call("PUT", "$path/$first", scope.editor, scope.version, mapOf("title" to "거절")).expect(404, "NOT_FOUND")
        call("POST", "$path/$first/checkout", scope.editor, scope.version).expect(404, "NOT_FOUND")
        upload("$path/$first/checkin", scope.editor, scope.version, MockMultipartFile("file", "a.txt", "text/plain", "a".toByteArray())).expect(404, "NOT_FOUND")
        call("GET", "$path/$first/revisions/${detail.revisionId}/content", scope.viewer).expect(404, "NOT_FOUND")
        assertThat(get(scope, "/documents")["items"]).hasSize(2)
        assertThat(count("select count(*) from pdm_document_checkout where document_id in (?, ?)", first, second)).isZero()
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    // ---- 다른 세션 ----

    /** 다른 연결이 [prepare]의 잠금을 쥔 채로 [block]을 실행하고 되돌린다. */
    private fun holding(prepare: (Connection) -> Unit, block: () -> Unit) = dataSource.connection.use { holder ->
        holder.autoCommit = false
        try {
            prepare(holder)
            block()
        } finally {
            holder.rollback()
        }
    }

    /** 다른 연결의 미커밋 INSERT 뒤에서 [request]의 INSERT가 기다리게 한 다음 먼저 커밋한다. */
    private fun loseInsertRace(table: String, insert: (Connection) -> Unit, request: () -> Outcome): Outcome = dataSource.connection.use { holder ->
        val executor = Executors.newSingleThreadExecutor()
        holder.autoCommit = false
        try {
            insert(holder)
            val mark = sql.mark()
            val pending = executor.submit(Callable { request() })
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4)
            while (sql.since(mark).statements.none { it.isInsert && it.touches(table) }) {
                check(System.nanoTime() < deadline && !pending.isDone) { "요청이 $table INSERT에 도달하지 않았습니다." }
                Thread.sleep(20)
            }
            Thread.sleep(300)
            assertThat(pending.isDone).describedAs("INSERT가 유니크 인덱스에서 기다리는 중").isFalse()
            holder.commit()
            pending.get(20, TimeUnit.SECONDS)
        } finally {
            holder.rollback()
            holder.createStatement().use { it.execute("set session foreign_key_checks = 1") }
            executor.shutdownNow()
        }
    }

    private fun Connection.lockScopeRow() = prepareStatement("select id from pdm_scope where id = ? for update").use {
        it.setString(1, scope.id)
        it.executeQuery().use { rows -> check(rows.next()) }
    }

    private fun Connection.insertScope(code: String) = insert(
        "insert into pdm_scope (id, code, name, owner_id, change_seq, version, created_at, updated_at) values (?, ?, '먼저', ?, 0, 0, utc_timestamp(6), utc_timestamp(6))",
        UUID.randomUUID().toString(), code, uid(scope.manager),
    )

    /** FK 검사를 끄면 부모 행의 공유 잠금을 잡지 않아, API가 범위 잠금을 얻은 채로 유니크 인덱스까지 간다. */
    private fun Connection.insertPartWithoutParentLock(number: String) {
        createStatement().use { it.execute("set session foreign_key_checks = 0") }
        insert(
            "insert into pdm_part (id, scope_id, number, owner_id, version, created_at, updated_at) values (?, ?, ?, ?, 0, utc_timestamp(6), utc_timestamp(6))",
            UUID.randomUUID().toString(), scope.id, number, uid(scope.editor),
        )
    }

    private fun Connection.insert(statement: String, vararg values: String) = prepareStatement(statement).use {
        values.forEachIndexed { index, value -> it.setString(index + 1, value) }
        check(it.executeUpdate() == 1)
    }

    private companion object {
        const val LOCK_WAIT_TIMEOUT = 1205
        const val DUPLICATE_ENTRY = 1062
    }
}
