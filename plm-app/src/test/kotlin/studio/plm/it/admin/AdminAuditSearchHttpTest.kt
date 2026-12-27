package studio.plm.it.admin

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.util.UriComponentsBuilder
import org.springframework.web.util.UriUtils
import studio.plm.core.audit.CoreAuditLog
import studio.plm.core.audit.CoreAuditLogRepository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.time.Instant
import java.util.UUID

/** 감사 검색과 CSV의 업무 사례. H2와 MySQL이 같은 사례를 실행한다. 직접 넣은 행은 테스트마다 롤백한다. */
@Transactional
abstract class AuditSearchCases : PdmFixture() {
    @Autowired lateinit var logs: CoreAuditLogRepository

    protected lateinit var admin: String
    protected val time: Instant = Instant.parse("2036-05-01T00:00:00Z")
    protected val actorId = UUID.randomUUID().toString()

    @BeforeEach
    fun prepareAdmin() {
        admin = login(SystemRole.ADMIN)
    }

    protected fun insert(
        action: String = "TASK_UPDATED",
        module: String = "PMS",
        scope: String = "p-1",
        actor: String = actorId,
        trace: String? = null,
        at: Instant = time,
        subject: ExternalArtifactRef = ExternalArtifactRef("PMS", "TASK", "t-1"),
        before: String? = null,
        after: String? = null,
    ): String = logs.saveAndFlush(CoreAuditLog(actor, ScopeRef(module, scope), subject, action, before, after, trace, at)).id

    private fun query(vararg filter: Pair<String, String>) =
        if (filter.isEmpty()) "" else filter.joinToString("&", "?") { (k, v) -> "$k=${UriUtils.encode(v, Charsets.UTF_8)}" }

    /** 이미 인코딩한 주소를 다시 인코딩하지 않도록 URI로 보낸다. */
    protected fun request(path: String, login: String?, vararg filter: Pair<String, String>): PdmReply {
        val uri = UriComponentsBuilder.fromUriString("/api/v1$path${query(*filter)}").build(true).toUri()
        val builder = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get(uri)
        login?.let { builder.header("X-Demo-User", it) }
        val response = mvc.perform(builder).andReturn().response
        val json = response.contentType?.contains("json") == true
        return PdmReply(response.status, if (json) mapper.readTree(response.contentAsByteArray) else mapper.nullNode(), response)
    }

    protected fun search(vararg filter: Pair<String, String>): List<JsonNode> =
        request(SEARCH, admin, *filter).expect(200)["items"].toList()

    protected fun ids(vararg filter: Pair<String, String>) = search(*filter).map { it["id"].asText() }

    protected fun csv(vararg filter: Pair<String, String>): String {
        val reply = request(EXPORT, admin, *filter)
        assertThat(reply.status).isEqualTo(200)
        return String(reply.raw.contentAsByteArray, Charsets.UTF_8)
    }

    /** RFC 4180 파서. 따옴표 안의 쉼표·줄바꿈을 값으로 읽는다. */
    protected fun parse(csv: String): List<List<String>> {
        assertThat(csv).startsWith("\uFEFF").endsWith("\r\n")
        val rows = mutableListOf<List<String>>()
        var row = mutableListOf<String>()
        val cell = StringBuilder()
        var quoted = false
        var i = 1
        while (i < csv.length) {
            val c = csv[i]
            when {
                quoted && c == '"' && csv.getOrNull(i + 1) == '"' -> { cell.append('"'); i++ }
                c == '"' -> quoted = !quoted
                quoted -> cell.append(c)
                c == ',' -> { row += cell.toString(); cell.clear() }
                c == '\r' && csv.getOrNull(i + 1) == '\n' -> { row += cell.toString(); cell.clear(); rows += row; row = mutableListOf(); i++ }
                else -> { check(c != '\r' && c != '\n') { "따옴표 없는 줄바꿈" }; cell.append(c) }
            }
            i++
        }
        check(!quoted && row.isEmpty() && cell.isEmpty())
        return rows
    }

    private fun JsonNode.cells() = listOf(
        this["occurredAt"], this["actorId"], this["action"], this["scopeModule"], this["scopeId"],
        this["subjectRef"]["module"], this["subjectRef"]["entityType"], this["subjectRef"]["entityId"], this["subjectRef"]["revisionId"],
        this["beforeState"], this["afterState"], this["traceId"], this["id"],
    ).map { if (it.isNull) "" else it.asText() }

    /** 같은 조건의 검색과 CSV가 같은 행을 같은 순서로 주는지 확인하고 검색 결과를 돌려준다. */
    protected fun same(vararg filter: Pair<String, String>): List<JsonNode> {
        val items = search(*filter)
        assertThat(parse(csv(*filter)).drop(1)).isEqualTo(items.map { it.cells() })
        return items
    }

    @Test
    fun `각 조건과 조합은 완전 일치 AND이며 CSV도 같은 행을 준다`() {
        val other = UUID.randomUUID().toString()
        val trace = UUID.randomUUID().toString()
        val a = insert(action = "TASK_CREATED", trace = trace, at = time.plusSeconds(3))
        val b = insert(action = "TASK_UPDATED", trace = trace, at = time.plusSeconds(2))
        val c = insert(action = "BOM_UPDATED", module = "PDM", scope = "s-1", at = time.plusSeconds(1))
        val d = insert(action = "SETTING_UPDATED", module = "CORE", scope = "SETTING")
        val e = insert(action = "TASK_CREATED", actor = other, trace = trace, at = time.plusSeconds(4))

        fun check(vararg filter: Pair<String, String>, expected: List<String>) =
            assertThat(same(*filter).map { it["id"].asText() }).describedAs(filter.toList().toString()).isEqualTo(expected)
        check("actorId" to actorId, expected = listOf(a, b, c, d))
        check("traceId" to trace, expected = listOf(e, a, b))
        check("actorId" to actorId, "module" to "PMS", expected = listOf(a, b))
        check("actorId" to actorId, "module" to "PDM", expected = listOf(c))
        check("actorId" to actorId, "module" to "CORE", expected = listOf(d))
        check("traceId" to trace, "action" to "TASK_CREATED", expected = listOf(e, a))
        check("traceId" to trace, "action" to "TASK_CREATED", "actorId" to actorId, "module" to "PMS", "from" to "$time", expected = listOf(a))
        check("traceId" to trace, "module" to "PDM", expected = emptyList())
        // 접두어, 와일드카드, 대소문자만 다른 값은 일치하지 않는다.
        check("actorId" to actorId, "action" to "TASK", expected = emptyList())
        check("actorId" to actorId, "action" to "TASK%", expected = emptyList())
        check("actorId" to actorId, "action" to "task_created", expected = emptyList())
        check("actorId" to actorId.uppercase(), expected = emptyList())
        check("traceId" to trace.uppercase(), expected = emptyList())
        check("traceId" to "$trace ", expected = emptyList())
        check("action" to "x' or '1'='1", expected = emptyList())
    }

    @Test
    fun `from은 포함하고 to는 제외하며 같은 시각은 ID 역순이다`() {
        val same = List(5) { insert(at = time) }.sortedDescending()
        val before = insert(at = time.minusNanos(1000))
        val after = insert(at = time.plusNanos(1000))
        val mine = "actorId" to actorId
        assertThat(same(mine).map { it["id"].asText() }).isEqualTo(listOf(after) + same + before)
        assertThat(ids(mine, "from" to "$time")).isEqualTo(listOf(after) + same)
        assertThat(ids(mine, "to" to "$time")).containsExactly(before)
        assertThat(ids(mine, "from" to "$time", "to" to "2036-05-01T00:00:00.000001Z")).isEqualTo(same)
        assertThat(ids(mine, "from" to "2036-05-01T00:00:00.000001Z")).containsExactly(after)
        assertThat(ids(mine, "limit" to "3")).isEqualTo(listOf(after) + same.take(2))
    }

    @Test
    fun `저장 정밀도인 마이크로초까지 경계가 정확하고 더 세밀한 시각은 반올림하지 않고 거부한다`() {
        // 저장할 수 있는 이웃한 시각마다 두 행씩 넣는다. 같은 시각은 ID 역순이다.
        val micros = listOf(-1L, 0L, 1L, 499_999L, 500_000L, 999_999L, 1_000_000L)
        val rows = micros.flatMap { micro -> List(2) { insert(at = time.plusNanos(micro * 1000)) to micro } }
            .sortedWith(compareByDescending<Pair<String, Long>> { it.second }.thenByDescending { it.first })
        val mine = "actorId" to actorId
        assertThat(same(mine).map { it["id"].asText() }).isEqualTo(rows.map { it.first })
        fun expected(range: (Long) -> Boolean) = rows.filter { range(it.second) }.map { it.first }
        for (micro in micros) {
            val at = "${time.plusNanos(micro * 1000)}"
            assertThat(same(mine, "from" to at).map { it["id"].asText() }).describedAs("from $at").isEqualTo(expected { it >= micro })
            assertThat(same(mine, "to" to at).map { it["id"].asText() }).describedAs("to $at").isEqualTo(expected { it < micro })
        }
        // 소수 자릿수는 1~6자리를 모두 받고 같은 시각이면 같은 결과다.
        for (half in listOf("5", "50", "500", "5000", "50000", "500000")) {
            assertThat(ids(mine, "from" to "2036-05-01T00:00:00.${half}Z")).isEqualTo(expected { it >= 500_000 })
            assertThat(ids(mine, "to" to "2036-05-01T00:00:00.${half}Z")).isEqualTo(expected { it < 500_000 })
        }
        for (field in listOf("from", "to")) for (fine in listOf("0000001", "4999995", "9999999", "000000001", "")) {
            invalid("INVALID_FORMAT", field to "2036-05-01T00:00:00.${fine}Z")
        }
    }

    @Test
    fun `상한은 1에서 1000이고 기본은 200이며 CSV도 같은 수를 준다`() {
        repeat(1001) { insert(at = time.plusSeconds(it.toLong())) }
        val mine = "actorId" to actorId
        assertThat(request(SEARCH, admin, mine).expect(200)["limit"].asInt()).isEqualTo(200)
        assertThat(same(mine)).hasSize(200)
        assertThat(same(mine, "limit" to "1").single()["occurredAt"].asText()).isEqualTo("${time.plusSeconds(1000)}")
        val all = same(mine, "limit" to "1000")
        assertThat(all).hasSize(1000)
        assertThat(all.last()["occurredAt"].asText()).isEqualTo("${time.plusSeconds(1)}")
        listOf("0", "1001", "-1", "99999999999").forEach { invalid("OUT_OF_RANGE", "limit" to it) }
        listOf("", "abc", "1.5", "+5", " 5").forEach { invalid("INVALID_FORMAT", "limit" to it) }
    }

    private fun invalid(code: String, vararg filter: Pair<String, String>) = listOf(SEARCH, EXPORT).forEach { path ->
        val violation = request(path, admin, *filter).expect(400, "INVALID_INPUT")["violations"].single()
        assertThat(violation["code"].asText()).describedAs("$path ${filter.toList()}").isEqualTo(code)
        // 권한 확인이 입력 확인보다 먼저다.
        request(path, login(), *filter).expect(403, "FORBIDDEN")
        request(path, null, *filter).expect(401, "UNAUTHENTICATED")
    }

    @Test
    fun `잘못된 조건은 400이고 권한이 없으면 조건을 보기 전에 401과 403이다`() {
        listOf("core", "AUTH", "", "CORE,PMS").forEach { invalid("INVALID_FORMAT", "module" to it) }
        invalid("INVALID_FORMAT", "module" to "CORE", "module" to "PMS")
        listOf("actorId", "action", "traceId").forEach { invalid("INVALID_FORMAT", it to " ") }
        listOf("", "2036-05-01", "2036-05-01T00:00:00", "2036-05-01T09:00:00+09:00", "2036-02-30T00:00:00Z", "2036-05-01T00:00:00.1234567Z", "0000-01-01T00:00:00Z")
            .forEach { invalid("INVALID_FORMAT", "from" to it); invalid("INVALID_FORMAT", "to" to it) }
        invalid("INVALID_DATE_RANGE", "from" to "$time", "to" to "$time")
        invalid("INVALID_DATE_RANGE", "from" to "${time.plusSeconds(1)}", "to" to "$time")
        listOf(SEARCH, EXPORT, "/admin/permissions/matrix").forEach {
            request(it, null).expect(401, "UNAUTHENTICATED")
            request(it, login()).expect(403, "FORBIDDEN")
        }
    }

    @Test
    fun `60초와 24시와 없는 날짜는 다른 시각으로 바꾸지 않고 검색과 CSV의 from과 to에서 모두 거부한다`() {
        val times = listOf(
            // 60초는 윤초가 실제로 있었던 날에도 받지 않는다.
            "2036-05-01T23:59:60Z", "2036-05-01T23:59:60.0Z", "2036-05-01T23:59:60.123456Z", "2016-12-31T23:59:60Z", "2036-05-01T12:00:60Z", "2036-05-01T00:00:61Z",
            "2036-05-01T24:00:00Z", "2036-05-01T24:00:00.0Z", "2036-05-01T24:00:00.000000Z", "2036-05-01T24:00:01Z", "2036-05-01T25:00:00Z",
            "2036-05-01T23:60:00Z", "2036-05-01T00:99:00Z",
            "2035-02-29T00:00:00Z", "2100-02-29T00:00:00Z", "2036-02-30T00:00:00Z", "2036-04-31T00:00:00Z", "2036-13-01T00:00:00Z", "2036-00-01T00:00:00Z", "2036-05-00T00:00:00Z",
            "2036-05-01T23:59:59.9999999Z", "2036-05-01T23:59:59.000000000Z",
        )
        val accepted = times.flatMap { at ->
            listOf(SEARCH, EXPORT).flatMap { path ->
                listOf("from", "to").filter { request(path, admin, it to at).status != 400 }.map { "$path $it=$at" }
            }
        }
        assertThat(accepted).isEmpty()
        for (at in times) for (field in listOf("from", "to")) invalid("INVALID_FORMAT", field to at)
    }

    @Test
    fun `하루의 마지막 1초와 윤일과 자정의 경계에서 검색과 CSV가 from은 포함하고 to는 제외한다`() {
        val rows = listOf(
            "2036-02-29T00:00:00Z", "2036-02-29T23:59:58.999999Z", "2036-02-29T23:59:59Z", "2036-02-29T23:59:59.500000Z",
            "2036-02-29T23:59:59.999999Z", "2036-03-01T00:00:00Z",
        ).map { Instant.parse(it) }.associateWith { insert(at = it) }
        val mine = "actorId" to actorId
        fun expected(range: (Instant) -> Boolean) = rows.filterKeys(range).values.reversed()
        val bounds = listOf(
            "2036-02-29T00:00:00Z", "2036-02-29T23:59:59Z", "2036-02-29T23:59:59.5Z", "2036-02-29T23:59:59.500000Z",
            "2036-02-29T23:59:59.999999Z", "2036-03-01T00:00:00Z",
        )
        for (bound in bounds) {
            val at = Instant.parse(bound)
            assertThat(same(mine, "from" to bound).map { it["id"].asText() }).describedAs("from $bound").isEqualTo(expected { it >= at })
            assertThat(same(mine, "to" to bound).map { it["id"].asText() }).describedAs("to $bound").isEqualTo(expected { it < at })
        }
        assertThat(same(mine, "from" to "2036-02-29T23:59:59Z", "to" to "2036-03-01T00:00:00Z").map { it["occurredAt"].asText() })
            .containsExactly("2036-02-29T23:59:59.999999Z", "2036-02-29T23:59:59.500Z", "2036-02-29T23:59:59Z")
        assertThat(same(mine, "from" to "2036-02-29T23:59:59.5Z", "to" to "2036-02-29T23:59:59.999999Z").map { it["occurredAt"].asText() })
            .containsExactly("2036-02-29T23:59:59.500Z")
    }

    @Test
    fun `인증 감사는 두 행위의 사실만 나오고 다른 행위는 조건으로 지정해도 나오지 않는다`() {
        val subject = ExternalArtifactRef("CORE", "USER", actorId)
        fun auth(action: String) = insert(action, "CORE", "AUTH", subject = subject, before = "synthetic-before", after = "synthetic-after")
        val allowed = listOf("AUTH_INITIAL_PASSWORD_SET", "AUTH_PASSWORD_RESET").map(::auth)
        val hidden = listOf("AUTH_LOGIN_SUCCESS", "AUTH_LOGIN_FAILED", "AUTH_LOGOUT", "AUTH_PASSWORD_CHANGED", "AUTH_OTHER")
        hidden.forEach { auth(it) }

        val mine = "actorId" to actorId
        for (filter in listOf(arrayOf(mine), arrayOf(mine, "module" to "CORE"))) {
            val rows = same(*filter)
            assertThat(rows.map { it["id"].asText() }).containsExactlyInAnyOrderElementsOf(allowed)
            assertThat(rows).allSatisfy { assertThat(it["beforeState"].isNull && it["afterState"].isNull).isTrue() }
        }
        hidden.forEach { assertThat(same(mine, "action" to it)).isEmpty() }
        assertThat(same(mine, "action" to "AUTH_PASSWORD_RESET")).hasSize(1)
        assertThat(csv(mine)).doesNotContain("synthetic-", "AUTH_LOG", "AUTH_PASSWORD_CHANGED", "AUTH_OTHER")
    }

    @Test
    fun `상태는 역할과 활성 여부 코드만 싣고 입력이 섞일 수 있는 전문은 싣지 않는다`() {
        insert("USER_ROLE_CHANGED", "CORE", "USERS", before = "USER", after = "ADMIN", at = time.plusSeconds(5))
        insert("USER_DEACTIVATED", "CORE", "USERS", before = "ACTIVE", after = "synthetic-free-text", at = time.plusSeconds(4))
        insert("USER_CREATED", "CORE", "USERS", after = "login=synthetic, role=USER", at = time.plusSeconds(3))
        insert("SETTING_UPDATED", "CORE", "SETTING", before = "synthetic", after = "ACTIVE", at = time.plusSeconds(2))
        insert("USER_ROLE_CHANGED", "PMS", "p", before = "USER", after = "ADMIN", at = time.plusSeconds(1))
        val rows = same("actorId" to actorId)
        assertThat(rows.map { it["beforeState"].textValue() to it["afterState"].textValue() }).containsExactly(
            "USER" to "ADMIN", "ACTIVE" to null, null to null, null to null, null to null,
        )
        assertThat(rows.toString() + csv("actorId" to actorId)).doesNotContain("synthetic")
    }

    @Test
    fun `CSV는 BOM과 CRLF와 따옴표를 지키고 수식으로 읽힐 셀을 글자로 만든다`() {
        // 저장 열에 들어가는 값으로만 확인한다. 탭과 CR은 그 자체로 위험 시작 문자다.
        val dangerous = listOf("=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx", "  =1", "\u0001=1", "\n=1", "\u00A0@x", "\u200B+1", "\uFEFF-1", "＝1")
        val plain = listOf("쉼표,값", "따옴표\"값", "줄\r\n바꿈", "줄\n바꿈", "a=b", "1-2", "' x", " 앞 공백")
        (dangerous + plain).forEachIndexed { i, value -> insert(scope = value, at = time.minusSeconds(i.toLong())) }

        val reply = request(EXPORT, admin, "actorId" to actorId)
        assertThat(reply.status).isEqualTo(200)
        assertThat(reply.raw.getHeader("Content-Type")).isEqualTo("text/csv;charset=UTF-8")
        assertThat(reply.raw.getHeader("Content-Disposition")).startsWith("attachment;").contains(".csv")
        assertThat(reply.raw.getHeader("Cache-Control")).isEqualTo("no-store")
        assertThat(reply.raw.contentAsByteArray.take(3)).containsExactly(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte())
        val text = String(reply.raw.contentAsByteArray, Charsets.UTF_8)
        val rows = parse(text)
        assertThat(rows.first()).containsExactly(
            "occurredAt", "actorId", "action", "scopeModule", "scopeId", "subjectModule", "subjectType", "subjectId", "subjectRevisionId",
            "beforeState", "afterState", "traceId", "id",
        )
        assertThat(rows.drop(1).map { it[4] }).isEqualTo(dangerous.map { "'$it" } + plain)
        assertThat(text).contains("\"쉼표,값\"", "\"따옴표\"\"값\"", "\"줄\r\n바꿈\"", "\"'\rx\"")
        // 검색 JSON은 원래 값을 그대로 준다.
        assertThat(search("actorId" to actorId).map { it["scopeId"].asText() }).isEqualTo(dangerous + plain)
        assertThat(parse(csv("actorId" to UUID.randomUUID().toString()))).hasSize(1)
    }

    @Test
    fun `기존 관리자 작업 기록은 경로와 필드와 200건을 그대로 준다`() {
        repeat(201) { insert("USER_CREATED", "CORE", "USERS", after = "login=u$it, role=USER", at = time.plusSeconds(it.toLong())) }
        insert(at = time.plusSeconds(999))
        val rows = request("/admin/audit", admin).expect(200)
        assertThat(rows.fieldNames().asSequence().toList()).containsExactly("items")
        assertThat(rows["items"].map { it["afterState"].asText() }).isEqualTo((200 downTo 1).map { "login=u$it, role=USER" })
        assertThat(rows["items"][0].fieldNames().asSequence().toSet()).containsExactlyInAnyOrder(
            "id", "actorId", "action", "subjectRef", "beforeState", "afterState", "occurredAt", "traceId",
        )
        assertThat(search("actorId" to actorId, "limit" to "1")[0].fieldNames().asSequence().toSet()).containsExactlyInAnyOrder(
            "id", "actorId", "action", "scopeModule", "scopeId", "subjectRef", "beforeState", "afterState", "occurredAt", "traceId",
        )
    }

    @Test
    fun `실제 업무 변경의 기록을 행위자와 추적 ID로 찾는다`() {
        val pm = login()
        val created = call(
            "POST", "/projects", pm,
            body = mapOf(
                "code" to "AUD-${UUID.randomUUID().toString().take(8)}", "name" to "합성 프로젝트",
                "startDate" to "2027-01-01", "endDate" to "2027-06-30", "members" to emptyList<Any>(),
            ),
        )
        val projectId = created.expect(201)["id"].asText()
        val trace = created.raw.getHeader("X-Trace-Id")!!
        val row = same("traceId" to trace, "actorId" to uid(pm), "action" to "PROJECT_CREATED").single()
        assertThat(row["subjectRef"]["entityId"].asText()).isEqualTo(projectId)
        assertThat(row["scopeModule"].asText() to row["scopeId"].asText()).isEqualTo("PMS" to projectId)
        assertThat(row["afterState"].isNull).isTrue()
    }

    protected companion object {
        const val SEARCH = "/admin/audit/search"
        const val EXPORT = "/admin/audit/export.csv"
    }
}

@PdmIntegrationTest
class AdminAuditSearchHttpTest : AuditSearchCases()
