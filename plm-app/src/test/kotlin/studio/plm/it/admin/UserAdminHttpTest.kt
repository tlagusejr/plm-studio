package studio.plm.it.admin

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.testkit.FixedClockConfiguration
import studio.plm.core.testkit.MutableClock
import studio.plm.core.testkit.SqlEvent
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.time.Duration
import java.time.Instant
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 사용자 관리의 권한, 오류 순서, 잠금, 변경 기록. 데모는 켜고 시드는 끈 구성이라 데모 사용자 수에 기대는 테스트와 섞이지 않는다. */
@PdmIntegrationTest
class UserAdminHttpTest(
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val tx: TransactionTemplate,
    @Autowired private val clock: MutableClock,
) : PdmFixture() {
    private lateinit var admin: String

    private data class Saved(val role: String, val active: Boolean, val version: Long)

    @BeforeEach
    fun setUp() {
        admin = login(SystemRole.ADMIN)
    }

    // 추가

    @Test
    fun `추가한 사용자는 정규화한 login과 버전 0으로 저장되고 바로 로그인된다`() {
        val login = "New.${short()}"
        val created = create("  $login ", "  새 엔지니어 ").expect(201)

        assertThat(created.fieldNames().asSequence().toList()).containsExactlyInAnyOrder("id", "login", "displayName", "systemRole", "active", "version")
        assertThat(created["login"].asText()).isEqualTo(login.lowercase(Locale.ROOT))
        assertThat(created["displayName"].asText()).isEqualTo("새 엔지니어")
        assertThat(created["systemRole"].asText()).isEqualTo("USER")
        assertThat(created["active"].asBoolean()).isTrue()
        assertThat(created["version"].asLong()).isZero()
        assertThat(listed(created["id"].asText())).isEqualTo(created)
        assertThat(call("GET", "/me", login).expect(200)["id"]).isEqualTo(created["id"])
    }

    @Test
    fun `추가의 형식 오류는 필드와 함께 400이고 아무것도 만들지 않는다`() {
        val before = userCount()
        val valid = mapOf("login" to "u-${short()}", "displayName" to "이름", "systemRole" to "USER")
        listOf("", " ", "-a", "a b", "한글", "a".repeat(65)).forEach { invalid(post(valid + ("login" to it)), "INVALID_FORMAT", "login") }
        listOf("", "  ", "가".repeat(101)).forEach { invalid(post(valid + ("displayName" to it)), "OUT_OF_RANGE", "displayName") }
        listOf("OWNER", "admin", "", 0).forEach { invalid(post(valid + ("systemRole" to it)), "INVALID_FORMAT", "systemRole") }
        valid.keys.forEach {
            invalid(post(valid - it), "REQUIRED", it)
            invalid(post(valid + (it to null)), "REQUIRED", it)
        }
        assertThat(userCount()).isEqualTo(before)
        create("a".repeat(28) + UUID.randomUUID(), "가".repeat(100)).expect(201)
    }

    @Test
    fun `비활성 사용자의 login으로도 추가할 수 없다`() {
        val login = login()
        val id = uid(login)
        listOf(true, false).forEach { active ->
            if (!active) putActive(id, false).expect(200)
            conflict(create(login.uppercase(Locale.ROOT), "다른 사람"), "DUPLICATE")
        }
        assertThat(audits(id)).containsExactly("USER_DEACTIVATED")
    }

    // 확인 순서

    @Test
    fun `인증, 형식, 권한, 대상, 버전, 자기 자신 순으로 확인한다`() {
        val user = login()
        val target = uid(login())
        val missing = UUID.randomUUID().toString()
        val self = uid(admin)
        for ((suffix, body, broken) in listOf(
            Triple("role", mapOf("systemRole" to "USER"), mapOf("systemRole" to "NONE")),
            Triple("active", mapOf("active" to false), mapOf("active" to "x")),
        )) {
            fun put(id: String, login: String?, version: Long?, content: Any = body) = call("PUT", "/admin/users/$id/$suffix", login, version, content)
            put(missing, null, null, broken).expect(401, "UNAUTHENTICATED")
            put(missing, "nobody", 0).expect(401, "UNAUTHENTICATED")
            invalid(put(missing, user, null), "IF_MATCH_REQUIRED", "If-Match")
            invalid(put(missing, user, 0, broken), "INVALID_FORMAT", body.keys.single())
            invalid(put(missing, user, 0, emptyMap<String, Any>()), "REQUIRED", body.keys.single())
            forbidden(put(missing, user, 99))
            forbidden(put(target, user, 99))
            put(missing, admin, 99).expect(404, "NOT_FOUND")
            conflict(put(self, admin, 99), "STALE_VERSION")
            conflict(put(self, admin, 0), "INVALID_TRANSITION")
        }
        for (header in listOf("0", "\"a\"", "W/\"0\"", "\"-1\"", "\"0\", \"1\"")) {
            val reply = raw("PUT", "/admin/users/$target/role", """{"systemRole":"ADMIN"}""", header)
            assertThat(reply.first).describedAs(header).isEqualTo(400)
            assertThat(reply.second["violations"].single()["code"].asText()).isEqualTo("IF_MATCH_INVALID")
        }
        assertThat(saved(target)).isEqualTo(Saved("USER", true, 0))
        assertThat(saved(self)).isEqualTo(Saved("ADMIN", true, 0))
        assertThat(audits(target) + audits(self)).isEmpty()
    }

    @Test
    fun `USER는 여섯 요청 모두 403이고 대상이 있는지에 따라 응답이 달라지지 않는다`() {
        val user = login()
        val ids = listOf(uid(login()), UUID.randomUUID().toString(), "not-a-uuid", uid(user))
        val bodies = ids.flatMap { id ->
            listOf(
                call("PUT", "/admin/users/$id/role", user, 0, mapOf("systemRole" to "ADMIN")),
                call("PUT", "/admin/users/$id/active", user, 0, mapOf("active" to false)),
                call("GET", "/admin/users/$id/work", user),
            )
        } + listOf(
            call("GET", "/admin/users", user),
            call("GET", "/admin/audit", user),
            call("POST", "/admin/users", user, null, mapOf("login" to user, "displayName" to "이름", "systemRole" to "ADMIN")),
        )
        assertThat(bodies.map { forbidden(it).without("traceId") }.toSet()).hasSize(1)
        assertThat(ids.filter { it.length == 36 }.sumOf { audits(it).size }).isZero()
        assertThat(saved(uid(user))).isEqualTo(Saved("USER", true, 0))
    }

    @Test
    fun `없는 사용자와 표준 표기가 아닌 ID는 404다`() {
        val target = uid(login())
        for (id in listOf(UUID.randomUUID().toString(), target.uppercase(Locale.ROOT), "not-a-uuid")) {
            putRole(id, "ADMIN").expect(404, "NOT_FOUND")
            putActive(id, false).expect(404, "NOT_FOUND")
            call("GET", "/admin/users/$id/work", admin).expect(404, "NOT_FOUND")
        }
        assertThat(saved(target)).isEqualTo(Saved("USER", true, 0))
    }

    @Test
    fun `지원하지 않는 메서드는 405다`() {
        val target = uid(login())
        call("DELETE", "/admin/users/$target/role", admin).expect(405, "METHOD_NOT_ALLOWED")
        call("PATCH", "/admin/users", admin).expect(405, "METHOD_NOT_ALLOWED")
        call("POST", "/admin/audit", admin).expect(405, "METHOD_NOT_ALLOWED")
    }

    @Test
    fun `active가 참·거짓이 아니면 거짓으로 읽지 않고 400이다`() {
        val target = uid(login())
        invalid(call("PUT", "/admin/users/$target/active", admin, 0, mapOf("active" to null)), "REQUIRED", "active")
        listOf(0, 1, "", "false", emptyList<Any>()).forEach {
            invalid(call("PUT", "/admin/users/$target/active", admin, 0, mapOf("active" to it)), "INVALID_FORMAT", "active")
        }
        assertThat(saved(target)).isEqualTo(Saved("USER", true, 0))
    }

    // 변경

    @Test
    fun `역할 변경은 다음 요청부터 적용된다`() {
        val target = login()
        val id = uid(target)
        forbidden(call("GET", "/admin/users", target))

        assertThat(putRole(id, "ADMIN").expect(200)).isEqualTo(listed(id))
        assertThat(saved(id)).isEqualTo(Saved("ADMIN", true, 1))
        call("GET", "/admin/users", target).expect(200)
        assertThat(call("GET", "/me", target).expect(200)["systemRole"].asText()).isEqualTo("ADMIN")

        putRole(id, "USER", 1).expect(200)
        assertThat(saved(id)).isEqualTo(Saved("USER", true, 2))
        forbidden(call("GET", "/admin/users", target))
        assertThat(audits(id)).containsExactly("USER_ROLE_CHANGED", "USER_ROLE_CHANGED")
    }

    @Test
    fun `비활성화하면 다음 요청이 401이고 재활성화하면 같은 ID와 역할, 멤버십으로 돌아온다`() {
        val scope = newScope()
        val id = uid(scope.editor)
        val member = call("GET", scope.path, scope.editor).expect(200)

        putActive(id, false).expect(200)
        assertThat(saved(id)).isEqualTo(Saved("USER", false, 1))
        call("GET", "/me", scope.editor).expect(401, "UNAUTHENTICATED")
        call("GET", scope.path, scope.editor).expect(401, "UNAUTHENTICATED")

        putActive(id, true, 1).expect(200)
        assertThat(call("GET", "/me", scope.editor).expect(200)["id"].asText()).isEqualTo(id)
        assertThat(call("GET", scope.path, scope.editor).expect(200)).isEqualTo(member)
    }

    @Test
    fun `비활성 ADMIN의 역할을 내린 뒤 재활성화할 수 있다`() {
        val target = login(SystemRole.ADMIN)
        val id = uid(target)
        putActive(id, false).expect(200)
        putRole(id, "USER", 1).expect(200)
        putActive(id, true, 2).expect(200)
        assertThat(saved(id)).isEqualTo(Saved("USER", true, 3))
        forbidden(call("GET", "/admin/users", target))
    }

    @Test
    fun `같은 값 저장은 자신에게도 200이고 버전과 기록이 그대로다`() {
        val target = uid(login())
        val self = uid(admin)
        putRole(target, "USER").expect(200)
        putActive(target, true).expect(200)
        putRole(self, "ADMIN").expect(200)
        putActive(self, true).expect(200)
        assertThat(saved(target)).isEqualTo(Saved("USER", true, 0))
        assertThat(saved(self)).isEqualTo(Saved("ADMIN", true, 0))
        assertThat(audits(target) + audits(self)).isEmpty()
        conflict(putRole(target, "USER", 7), "STALE_VERSION")
    }

    @Test
    fun `자신은 내리거나 비활성화할 수 없고 아무것도 바뀌지 않는다`() {
        val self = uid(admin)
        listOf(putRole(self, "USER"), putActive(self, false)).forEach {
            assertThat(conflict(it, "INVALID_TRANSITION")["message"].asText())
                .isEqualTo("자신의 관리자 권한은 내리거나 비활성화할 수 없습니다. 다른 관리자가 바꿔야 합니다.")
        }
        assertThat(saved(self)).isEqualTo(Saved("ADMIN", true, 0))
        assertThat(audits(self)).isEmpty()
    }

    // 변경 기록

    @Test
    fun `네 가지 변경을 한 건씩 최신순으로 남긴다`() {
        val login = "audit-${short()}"
        // 이 구성의 시계는 멈춰 있다. 200건을 채우는 테스트보다 늦은 시각을 써서 실행 순서와 관계없이 목록 앞에 나오게 한다.
        val id = at(Duration.ofDays(1)) { create(login, "기록").expect(201)["id"].asText() }
        at(Duration.ofDays(2)) { putRole(id, "ADMIN").expect(200) }
        at(Duration.ofDays(3)) { putActive(id, false, 1).expect(200) }
        at(Duration.ofDays(4)) { putActive(id, true, 2).expect(200) }

        val rows = call("GET", "/admin/audit", admin).expect(200)["items"].filter { it["subjectRef"]["entityId"].asText() == id }
        assertThat(rows.map { listOf(it["action"], it["beforeState"], it["afterState"]).map { v -> if (v.isNull) null else v.asText() } }).containsExactly(
            listOf("USER_REACTIVATED", "INACTIVE", "ACTIVE"),
            listOf("USER_DEACTIVATED", "ACTIVE", "INACTIVE"),
            listOf("USER_ROLE_CHANGED", "USER", "ADMIN"),
            listOf("USER_CREATED", null, "login=$login, role=USER"),
        )
        rows.forEach {
            assertThat(it["actorId"].asText()).isEqualTo(uid(admin))
            assertThat(it["traceId"].asText()).isNotBlank()
            assertThat(it["subjectRef"]["module"].asText() to it["subjectRef"]["entityType"].asText()).isEqualTo("CORE" to "USER")
        }
        assertThat(jdbc.queryForList("select distinct concat(scope_module, '/', scope_id) from core_audit_log where subject_id = ?", String::class.java, id))
            .containsExactly("CORE/USERS")
    }

    @Test
    fun `변경 기록은 최신 200건까지만 준다`() {
        val id = uid(login())
        repeat(201) { at(Duration.ofSeconds(it + 1L)) { putRole(id, if (it % 2 == 0) "ADMIN" else "USER", it.toLong()).expect(200) } }
        val items = call("GET", "/admin/audit", admin).expect(200)["items"]
        assertThat(items).hasSize(200)
        assertThat(items.map { Instant.parse(it["occurredAt"].asText()) }).isSortedAccordingTo(Comparator.reverseOrder())
        val first = FixedClockConfiguration.DEFAULT_INSTANT.plusSeconds(1)
        assertThat(items.map { Instant.parse(it["occurredAt"].asText()) }).describedAs("가장 오래된 기록이 빠진다").doesNotContain(first)
    }

    @Test
    fun `기록에 실패하면 사용자 변경도 모두 되돌린다`() {
        val target = uid(login())
        val actor = uid(admin)
        val login = "rollback-${short()}"
        jdbc.execute("alter table core_audit_log add constraint ck_test_reject check (actor_id <> '$actor')")
        try {
            create(login, "이름").expect(500, "INTERNAL_ERROR")
            putRole(target, "ADMIN").expect(500, "INTERNAL_ERROR")
            putActive(target, false).expect(500, "INTERNAL_ERROR")
        } finally {
            jdbc.execute("alter table core_audit_log drop constraint ck_test_reject")
        }
        assertThat(users.findByLogin(login)).isNull()
        assertThat(saved(target)).isEqualTo(Saved("USER", true, 0))
        assertThat(audits(target)).isEmpty()
    }

    // 잠금

    @Test
    fun `쓰기의 첫 SQL은 사용자 PK 잠금이고 그 앞에 일반 조회가 없다`() {
        val target = uid(login())
        assertLocksFirst(2) { putRole(target, "ADMIN").expect(200) }
        assertLocksFirst(2) { putActive(target, false, 1).expect(200) }
        assertLocksFirst(2) { putActive(UUID.randomUUID().toString(), false).expect(404) }
        assertLocksFirst(1) { putActive("not-a-uuid", false).expect(404) }
        assertLocksFirst(1) { putActive(uid(admin), false).expect(409) }
        assertLocksFirst(1) { create("lock-${short()}", "이름").expect(201) }
    }

    @Test
    fun `잠금을 기다린 뒤에는 그 사이 커밋된 대상의 값으로 판정한다`() {
        val target = uid(login())
        val reply = whileLocked(target, "update core_user set system_role = 'ADMIN', version = version + 1 where id = ?") { putActive(target, false) }
        conflict(reply, "STALE_VERSION")
        assertThat(saved(target)).isEqualTo(Saved("ADMIN", true, 1))
    }

    @Test
    fun `잠금을 기다리는 사이 요청자가 권한을 잃으면 403이다`() {
        val target = uid(login())
        listOf("system_role = 'USER'", "active = false").forEachIndexed { index, change ->
            admin = login(SystemRole.ADMIN)
            val requester = uid(admin)
            val ops = listOf({ putActive(target, false) }, { putRole(target, "ADMIN") }, { create("denied-${short()}", "이름") })
            forbidden(whileLocked(requester, "update core_user set $change, version = version + 1 where id = ?", ops[index]))
        }
        assertThat(saved(target)).isEqualTo(Saved("USER", true, 0))
        assertThat(audits(target)).isEmpty()
    }

    @Test
    fun `잠금 대기 시간을 넘기면 409 LOCK_CONFLICT다`() {
        val target = uid(login())
        val reply = tx.execute {
            jdbc.queryForList("select id from core_user where id = ? for update", target)
            Executors.newSingleThreadExecutor().use { it.submit(Callable { putActive(target, false) }).get(20, TimeUnit.SECONDS) }
        }!!
        conflict(reply, "LOCK_CONFLICT")
        assertThat(saved(target)).isEqualTo(Saved("USER", true, 0))
    }

    @Test
    fun `두 ADMIN이 동시에 서로를 내려도 활성 ADMIN이 남는다`() {
        repeat(5) {
            val a = login(SystemRole.ADMIN)
            val b = login(SystemRole.ADMIN)
            val ids = listOf(uid(a), uid(b))
            val replies = race({ putRole(ids[1], "USER", 0, a) }, { putRole(ids[0], "USER", 0, b) })
            assertThat(replies.map { it.status }).containsExactlyInAnyOrder(200, 403)
            assertThat(ids.map { saved(it).role }).containsExactlyInAnyOrder("ADMIN", "USER")
            assertThat(ids.sumOf { audits(it).size }).isEqualTo(1)
        }
    }

    // 도구

    private fun <T> at(offset: Duration, block: () -> T): T {
        clock.set(FixedClockConfiguration.DEFAULT_INSTANT.plus(offset))
        try {
            return block()
        } finally {
            clock.set(FixedClockConfiguration.DEFAULT_INSTANT)
        }
    }

    private fun short() = UUID.randomUUID().toString().take(8)

    private fun post(body: Any) = call("POST", "/admin/users", admin, null, body)

    private fun create(login: String, name: String) = post(mapOf("login" to login, "displayName" to name, "systemRole" to "USER"))

    private fun putRole(id: String, role: String, version: Long = 0, login: String = admin) =
        call("PUT", "/admin/users/$id/role", login, version, mapOf("systemRole" to role))

    private fun putActive(id: String, active: Boolean, version: Long = 0) =
        call("PUT", "/admin/users/$id/active", admin, version, mapOf("active" to active))

    private fun raw(method: String, path: String, body: String, ifMatch: String): Pair<Int, JsonNode> {
        val response = mvc.perform(
            request(HttpMethod.valueOf(method), "/api/v1$path").header("X-Demo-User", admin).header("If-Match", ifMatch)
                .contentType(MediaType.APPLICATION_JSON).content(body),
        ).andReturn().response
        return response.status to mapper.readTree(response.contentAsByteArray)
    }

    private fun listed(id: String): JsonNode = call("GET", "/admin/users", admin).expect(200)["items"].single { it["id"].asText() == id }

    private fun userCount() = jdbc.queryForObject("select count(*) from core_user", Long::class.java)!!

    private fun saved(id: String): Saved = jdbc.queryForObject(
        "select system_role, active, version from core_user where id = ?",
        { rs, _ -> Saved(rs.getString(1), rs.getBoolean(2), rs.getLong(3)) },
        id,
    )!!

    private fun audits(id: String): List<String> =
        jdbc.queryForList("select action from core_audit_log where scope_module = 'CORE' and subject_id = ? order by occurred_at", String::class.java, id)

    private fun invalid(reply: PdmReply, code: String, field: String) {
        val error = reply.expect(400, "INVALID_INPUT")
        assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly(code to field)
    }

    private fun conflict(reply: PdmReply, code: String): JsonNode = reply.expect(409, code).also { assertThat(it["violations"]).isEmpty() }

    private fun forbidden(reply: PdmReply): JsonNode = reply.expect(403, "FORBIDDEN").also { assertThat(it["violations"]).isEmpty() }

    private fun JsonNode.without(field: String) = fields().asSequence().filter { it.key != field }.associate { it.key to it.value }

    /** 요청 확인(인증) 뒤의 쓰기 트랜잭션이 [locks]번의 PK 잠금으로 시작하고 그 뒤로는 다시 잠그지 않는다. */
    private fun assertLocksFirst(locks: Int, request: () -> Unit) {
        val statements: List<SqlEvent> = sql.capture(request).transactions().last()
        val leading = statements.takeWhile { it.isForUpdate }
        assertThat(leading).describedAs(statements.joinToString("\n") { it.sql!! }).hasSize(locks)
        assertThat(leading).allMatch { it.touches("core_user") && it.sql!!.contains(Regex("where \\w+\\.id=\\?")) && !it.sql!!.contains(" join ") }
        assertThat(statements.drop(locks)).noneMatch { it.isForUpdate }
    }

    /** 다른 트랜잭션이 [id] 행을 [change]로 바꾸고 커밋하기 직전에 [request]를 보내 잠금을 기다리게 한다. */
    private fun whileLocked(id: String, change: String, request: () -> PdmReply): PdmReply =
        Executors.newSingleThreadExecutor().use { pool ->
            val pending = tx.execute {
                jdbc.update(change, id)
                val mark = sql.mark()
                val sent = pool.submit(Callable { request() })
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
                while (sql.since(mark).statements.none { it.isForUpdate && it.touches("core_user") }) {
                    check(System.nanoTime() < deadline) { "잠금을 요청하지 않았다" }
                    Thread.sleep(10)
                }
                Thread.sleep(200)
                assertThat(sent.isDone).describedAs("잠금을 기다려야 한다").isFalse()
                sent
            }!!
            pending.get(20, TimeUnit.SECONDS)
        }
}
