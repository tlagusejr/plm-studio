package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.dao.DataAccessException
import studio.plm.it.pdm.PdmReply
import java.sql.Connection
import java.sql.SQLException
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

/** ECR의 실제 MySQL 8.0 검증. 마이그레이션 제약, 1:1 원자 연결, 최종 승인과의 직렬화, 중복 롤백, 정규 ID를 다룬다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmEcrTest : MysqlPdmFixture() {

    private class Released(val partId: String, val revisionId: String) {
        val input get() = mapOf("entityType" to "PART", "entityId" to partId, "revisionId" to revisionId)
    }

    private class Ecr(val id: String, val approvalId: String)

    @Test
    fun mysqlPdmEcrMigrationAddsUniqueLinkAndChecks() {
        val versions = jdbc.queryForList("select version from flyway_schema_history where success = 1", String::class.java)
        assertThat(versions).contains("202612230016", "202612230017")
        val constraints = jdbc.queryForList(
            "select constraint_name from information_schema.table_constraints where table_schema = database() and table_name in ('pdm_ecr', 'pdm_ecr_item')",
            String::class.java,
        )
        assertThat(constraints).contains(
            "uq_pdm_ecr_number", "uq_pdm_ecr_eco", "ck_pdm_ecr_status", "ck_pdm_ecr_link", "fk_pdm_ecr_eco",
            "uq_pdm_ecr_item", "fk_pdm_ecr_item_revision", "ck_pdm_ecr_item_type",
        )

        val part = released()
        val first = approved(part)
        val second = approved(part)
        val draft = draft(part)
        val ecoId = createEco(first.id, "ECO-${shortId()}").expect(201)["result"].id
        scope.version++
        assertThatThrownBy { jdbc.update("update pdm_ecr set eco_id = ? where id = ?", ecoId, second.id) }
            .isInstanceOf(DataAccessException::class.java)
        val other = write(scope, "POST", "/ecos", mapOf("number" to "ECO-${shortId()}", "title" to "직접"), scope.editor, 201).id
        assertThatThrownBy { jdbc.update("update pdm_ecr set eco_id = ? where id = ?", other, draft) }
            .isInstanceOf(DataAccessException::class.java)
        assertThat(count("select count(*) from pdm_ecr where eco_id is not null and scope_id = ?", scope.id)).isEqualTo(1)
    }

    @Test
    fun mysqlPdmEcrLinksExactlyOneEcoAtomically() {
        val ecr = approved(released())
        val expected = scope.version
        val number = "ECO-${shortId()}"

        val created = createEco(ecr.id, number, expected).expect(201)
        scope.version++

        assertThat(created["scopeVersion"].asLong()).isEqualTo(expected + 1)
        assertThat(created["result"]["ecrId"].asText()).isEqualTo(ecr.id)
        assertThat(count("select count(*) from pdm_ecr where id = ? and eco_id = ?", ecr.id, created["result"].id)).isEqualTo(1)
        createEco(ecr.id, "ECO-${shortId()}", expected).expect(409, "STALE_VERSION")
        createEco(ecr.id, "ECO-${shortId()}").expect(409, "INVALID_TRANSITION")
        assertThat(ecoCount()).isEqualTo(2) // 대상을 발행한 직접 ECO 1건 + 연결 ECO 1건
    }

    /** 같은 버전의 ECO 생성과 ECR 최종 승인을 양쪽 순서로 만든다. 중복이나 승인 전 연결은 생기지 않는다. */
    @Test
    fun mysqlPdmEcrEcoCreationAndFinalApprovalAreSerialized() {
        val part = released()
        listOf(true, false).forEach { approveFirst ->
            val ecr = submitted(part)
            val version = scope.version
            val number = "ECO-${shortId()}"
            val approval = { approve(ecr.approvalId, scope.approver, version) }
            val create = { createEco(ecr.id, number, version) }

            val (won, lost) = inOrder(ecr.id, if (approveFirst) approval else create, if (approveFirst) create else approval)

            if (approveFirst) {
                won.expect(200)
                lost.expect(409, "STALE_VERSION")
            } else {
                won.expect(409, "INVALID_TRANSITION")
                lost.expect(200)
            }
            scope.version++
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(get(scope, "/ecrs/${ecr.id}")["item"]["ecoId"].isNull).isTrue()
            createEco(ecr.id, number).expect(201)
            scope.version++
            assertThat(count("select count(*) from pdm_eco where scope_id = ? and number = ?", scope.id, number.uppercase())).isEqualTo(1)
        }
    }

    @Test
    fun mysqlPdmEcrConcurrentLinksAllowOnlyOne() {
        val ecr = approved(released())
        val version = scope.version
        val before = ecoCount()

        val (won, lost) = inOrder(ecr.id, { createEco(ecr.id, "ECO-${shortId()}", version) }, { createEco(ecr.id, "ECO-${shortId()}", version) })

        won.expect(201)
        lost.expect(409, "STALE_VERSION")
        scope.version++
        assertThat(ecoCount()).isEqualTo(before + 1)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    /** 서비스의 사전 중복 확인은 미커밋 행을 보지 못한다. DB 유니크 위반이어도 409이며 연결·감사·버전이 모두 롤백된다. */
    @Test
    fun mysqlPdmEcrDuplicateEcoNumberRollsBackEverything() {
        val ecr = approved(released())
        val number = "ECO-${shortId()}".uppercase()
        val before = get(scope, "/ecrs/${ecr.id}")
        val audits = get(scope, "/audit")
        val executor = Executors.newSingleThreadExecutor()

        val lost = try {
            dataSource.connection.use { holder ->
                holder.autoCommit = false
                try {
                    // FK 검사를 끄면 범위 행을 잠그지 않아 요청이 유니크 인덱스까지 간다.
                    holder.createStatement().use { it.execute("set session foreign_key_checks = 0") }
                    holder.insertEco(number)
                    val mark = sql.mark()
                    val pending = executor.submit(Callable { createEco(ecr.id, number) })
                    awaitBlocked(pending) { sql.since(mark).statements.any { it.isInsert && it.touches("pdm_eco") } }
                    holder.commit()
                    pending.get(20, TimeUnit.SECONDS)
                } finally {
                    holder.rollback()
                    holder.createStatement().use { it.execute("set session foreign_key_checks = 1") }
                }
            }
        } finally {
            executor.shutdownNow()
        }

        lost.expect(409, "DUPLICATE")
        assertThat(get(scope, "/ecrs/${ecr.id}")).isEqualTo(before)
        assertThat(get(scope, "/audit")).isEqualTo(audits)
        assertThat(count("select count(*) from pdm_eco where scope_id = ? and number = ?", scope.id, number)).isEqualTo(1)
    }

    @Test
    fun mysqlPdmEcrIdsMustBeCanonical() {
        val part = released()
        val draft = draft(part)
        val ecr = approved(part)
        listOf("pdm_ecr" to ecr.id, "pdm_part" to part.partId, "core_revision" to part.revisionId).forEach { (table, id) ->
            assertThat(count("select count(*) from $table where id = ?", upper(id))).describedAs("$table 의 ID collation").isEqualTo(1)
        }
        fun body(item: Map<String, String>) = mapOf("title" to "제목", "reason" to "사유", "items" to listOf(item))
        val requests = listOf(
            Triple("GET", "/pdm/scopes/${upper(scope.id)}/ecrs", null),
            Triple("GET", "${scope.path}/ecrs/${upper(ecr.id)}", null),
            Triple("PUT", "${scope.path}/ecrs/${upper(draft)}", body(part.input)),
            Triple("POST", "${scope.path}/ecrs/${upper(draft)}/submit", approversOf(scope.approver)),
            Triple("POST", "${scope.path}/ecrs/${upper(ecr.id)}/eco", mapOf("number" to "ECO-UPPER")),
            Triple("PUT", "${scope.path}/ecrs/$draft", body(part.input + ("entityId" to upper(part.partId)))),
            Triple("PUT", "${scope.path}/ecrs/$draft", body(part.input + ("revisionId" to upper(part.revisionId)))),
        )

        val accepted = requests.mapNotNull { (method, url, body) ->
            val reply = call(method, url, scope.editor, if (method == "GET") null else scope.version, body)
            "$method $url -> ${reply.status}".takeUnless { reply.status == 404 && reply.json["code"].asText() == "NOT_FOUND" }
        }

        assertThat(accepted).describedAs("404가 아닌 대문자 ID 요청").isEmpty()
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    // ---- 도구 ----

    /** ECR 없이 직접 만든 ECO로 품목 A.1을 발행한다. */
    private fun released(): Released {
        val created = part("ECR-${shortId()}")
        val ecoId = eco("REL-${shortId()}", ecoItem("PART", created.id, created.revisionId))
        approve(submit(ecoId, scope.approver), scope.approver).expect(200)
        scope.version++
        return Released(created.id, created.revisionId)
    }

    private fun draft(part: Released): String {
        val id = write(scope, "POST", "/ecrs", mapOf("number" to "ECR-${shortId()}", "title" to "요청", "reason" to "사유"), scope.editor, 201).id
        write(scope, "PUT", "/ecrs/$id", mapOf("title" to "요청", "reason" to "사유", "items" to listOf(part.input)), scope.editor)
        return id
    }

    private fun submitted(part: Released): Ecr {
        val id = draft(part)
        val approvalId = write(scope, "POST", "/ecrs/$id/submit", approversOf(scope.approver), scope.editor)["lastApprovalId"].asText()
        return Ecr(id, approvalId)
    }

    private fun approved(part: Released): Ecr = submitted(part).also {
        approve(it.approvalId, scope.approver).expect(200)
        scope.version++
    }

    private fun createEco(ecrId: String, number: String, version: Long = scope.version): PdmReply =
        call("POST", "${scope.path}/ecrs/$ecrId/eco", scope.editor, version, mapOf("number" to number))

    private fun ecoCount(): Int = count("select count(*) from pdm_eco where scope_id = ?", scope.id)

    private fun Connection.insertEco(number: String) = prepareStatement(
        "insert into pdm_eco (id, scope_id, number, title, reason, owner_id, status, last_approval_id, version, created_at, updated_at) " +
            "values (?, ?, ?, 'x', null, ?, 'DRAFT', null, 0, utc_timestamp(6), utc_timestamp(6))",
    ).use { statement ->
        listOf(UUID.randomUUID().toString(), scope.id, number, uid(scope.editor)).forEachIndexed { index, value -> statement.setString(index + 1, value) }
        check(statement.executeUpdate() == 1)
    }

    /**
     * ECR 행을 다른 연결이 잠근 동안 [first]가 범위 잠금을 쥔 채 ECR 잠금에서 멈추고, [second]가 범위 잠금에서 기다리게 한다.
     * 잠금을 풀면 항상 [first]가 먼저 끝난다.
     */
    private fun inOrder(ecrId: String, first: () -> PdmReply, second: () -> PdmReply): Pair<PdmReply, PdmReply> {
        val executor = Executors.newFixedThreadPool(2)
        try {
            return dataSource.connection.use { holder ->
                holder.autoCommit = false
                try {
                    holder.prepareStatement("select id from pdm_ecr where id = ? for update").use {
                        it.setString(1, ecrId)
                        it.executeQuery().use { rows -> if (!rows.next()) throw SQLException("ECR 행이 없습니다.") }
                    }
                    val mark = sql.mark()
                    fun lockQueries(table: String) = sql.since(mark).statements.count { it.isForUpdate && it.touches(table) }
                    val leading = executor.submit(Callable { first() })
                    awaitBlocked(leading) { lockQueries("pdm_ecr") == 1 }
                    val trailing = executor.submit(Callable { second() })
                    awaitBlocked(trailing) { lockQueries("pdm_scope") == 2 }
                    assertThat(leading.isDone).isFalse()
                    holder.rollback()
                    leading.get(20, TimeUnit.SECONDS) to trailing.get(20, TimeUnit.SECONDS)
                } finally {
                    holder.rollback()
                }
            }
        } finally {
            executor.shutdownNow()
        }
    }

    /** [reached]의 SQL이 실행을 시작한 뒤에도 [pending]이 끝나지 않고 기다리는지 확인한다. */
    private fun awaitBlocked(pending: Future<*>, reached: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4)
        while (!reached()) {
            check(System.nanoTime() < deadline && !pending.isDone) { "요청이 기대한 SQL에 도달하지 않았습니다." }
            Thread.sleep(20)
        }
        Thread.sleep(300)
        assertThat(pending.isDone).describedAs("잠금에서 기다리는 중").isFalse()
    }
}
