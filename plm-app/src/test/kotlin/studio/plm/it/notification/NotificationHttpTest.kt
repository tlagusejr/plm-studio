package studio.plm.it.notification

import com.fasterxml.jackson.databind.JsonNode
import jakarta.servlet.http.Cookie
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.test.web.servlet.post
import org.springframework.test.web.servlet.request
import org.springframework.transaction.IllegalTransactionStateException
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.notification.NotificationController
import studio.plm.core.auth.AuthService
import studio.plm.core.notification.CoreNotificationOutbox
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.testkit.SqlEventType
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.PdmRole
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.tracker.TicketCreateRequest
import studio.plm.pms.tracker.TicketSeverity
import studio.plm.pms.tracker.TicketKind
import studio.plm.pms.tracker.TicketWriteService
import java.time.Duration
import java.time.Instant
import java.util.UUID

/** 업무 사건마다 누구에게 무엇이 가는지와 본인 알림 API. */
@PdmIntegrationTest
class NotificationHttpTest : NotificationFixture() {
    @Autowired lateinit var outbox: NotificationOutbox
    @Autowired lateinit var tickets: TicketWriteService
    @Autowired lateinit var auth: AuthService

    @Test
    fun `순차 결재는 차례가 된 결재자에게, 최종 승인은 상신자에게만 간다`() {
        val p = newProject()
        val id = submit(p, p.qa, p.director)
        fun expect(login: String, seq: Int, category: String) = Sent(uid(login), category, "$id/$seq/$category", "PMS/APPROVAL/$id")
        val first = expect(p.qa, 1, "APPROVAL_REQUESTED")
        assertThat(sent(p.id)).containsExactly(first)

        write(p, "POST", "/approvals/$id/approve", emptyMap<String, Any>(), login = p.qa)
        val second = expect(p.director, 2, "APPROVAL_REQUESTED")
        assertThat(sent(p.id)).containsExactlyInAnyOrder(first, second)

        write(p, "POST", "/approvals/$id/approve", emptyMap<String, Any>(), login = p.director)
        assertThat(sent(p.id)).containsExactlyInAnyOrder(first, second, expect(p.pm, 2, "APPROVAL_APPROVED"))
    }

    @Test
    fun `반려는 상신자에게 의견 없이 가고 회수는 알리지 않는다`() {
        val p = newProject()
        val rejected = submit(p, p.qa)
        write(p, "POST", "/approvals/$rejected/reject", mapOf("comment" to "비밀 의견"), login = p.qa)
        fun requested(id: String) = Sent(uid(p.qa), "APPROVAL_REQUESTED", "$id/1/APPROVAL_REQUESTED", "PMS/APPROVAL/$id")
        val afterReject = listOf(requested(rejected), Sent(uid(p.pm), "APPROVAL_REJECTED", "$rejected/1/APPROVAL_REJECTED", "PMS/APPROVAL/$rejected"))
        assertThat(sent(p.id)).containsExactlyInAnyOrderElementsOf(afterReject)

        val withdrawn = submit(p, p.qa)
        write(p, "POST", "/approvals/$withdrawn/withdraw", null)
        assertThat(sent(p.id)).containsExactlyInAnyOrderElementsOf(afterReject + requested(withdrawn))
        jdbc.queryForList("select title, message from core_notification where scope_id = ?", p.id).forEach { assertNoSecret(it.toString()) }
    }

    @Test
    fun `프로젝트 소유자와 작업·산출물·티켓 담당자는 실제로 바뀐 때만 새 담당자에게 간다`() {
        val p = newProject()
        val other = login()
        write(p, "PUT", "${p.path}/members/${uid(other)}", mapOf("role" to "PM"))
        val expected = mutableListOf<Sent>()
        fun expect(type: String, id: String, login: String, before: Long) {
            expected += Sent(uid(login), "ASSIGNED", "PMS/$type/$id/v$before", "PMS/$type/$id")
        }

        val dates = mapOf("startDate" to "2027-01-01", "endDate" to "2027-01-10")
        var before = p.version
        val task = write(p, "POST", "${p.path}/tasks", dates + mapOf("title" to "비밀 작업", "sortNo" to 1, "assigneeId" to uid(p.engineer)), 201)["id"].asText()
        expect("TASK", task, p.engineer, before)
        write(p, "PATCH", "${p.path}/tasks/$task", mapOf("assigneeId" to uid(p.engineer), "title" to "새 제목"))
        write(p, "PATCH", "${p.path}/tasks/$task", mapOf("assigneeId" to null))
        write(p, "PATCH", "${p.path}/tasks/$task", mapOf("assigneeId" to uid(p.pm)))
        // 같은 사람을 다시 지정하면 버전이 달라 다른 사건이다.
        before = p.version
        write(p, "PATCH", "${p.path}/tasks/$task", mapOf("assigneeId" to uid(p.engineer)))
        expect("TASK", task, p.engineer, before)
        write(p, "POST", "${p.path}/tasks", dates + mapOf("title" to "본인", "sortNo" to 2, "assigneeId" to uid(p.pm)), 201)

        before = p.version
        val slot = deliverable(p, p.engineer)
        expect("DELIVERABLE", slot, p.engineer, before)
        write(p, "PATCH", "${p.path}/deliverables/$slot", mapOf("ownerId" to uid(p.engineer), "title" to "새 제목"))
        before = p.version
        write(p, "PATCH", "${p.path}/deliverables/$slot", mapOf("ownerId" to uid(other)))
        expect("DELIVERABLE", slot, other, before)
        write(p, "PATCH", "${p.path}/deliverables/$slot", mapOf("ownerId" to uid(p.pm)))

        before = p.version
        val ticket = ticket(p, p.engineer)
        expect("TICKET", ticket, p.engineer, before)
        write(p, "PATCH", "${p.path}/tickets/$ticket", mapOf("ownerId" to uid(p.engineer), "severity" to "LOW"))
        before = p.version
        write(p, "PATCH", "${p.path}/tickets/$ticket", mapOf("ownerId" to uid(other)))
        expect("TICKET", ticket, other, before)
        ticket(p, p.pm)

        before = p.version
        write(p, "PUT", "${p.path}/owner", mapOf("ownerId" to uid(other)))
        expect("PROJECT", p.id, other, before)

        assertThat(sent(p.id)).containsExactlyInAnyOrderElementsOf(expected)
    }

    @Test
    fun `취소 권한만 넘긴 경우는 알리지 않는다`() {
        val p = newProject()
        val second = login()
        val third = login()
        listOf(second, third).forEach { write(p, "PUT", "${p.path}/members/${uid(it)}", mapOf("role" to "PM")) }
        val before = p.version
        // 취소 권한이 없는 PM이 소유자를 바꾸면 취소 권한은 처음 PM에게 남는다.
        write(p, "PUT", "${p.path}/owner", mapOf("ownerId" to uid(second)), login = third)
        write(p, "PUT", "${p.path}/owner", mapOf("ownerId" to uid(second)))
        assertThat(p.version).isEqualTo(before + 2)
        assertThat(sent(p.id)).containsExactly(Sent(uid(second), "ASSIGNED", "PMS/PROJECT/${p.id}/v$before", "PMS/PROJECT/${p.id}"))
    }

    @Test
    fun `PDM 소유자 변경과 결재도 PDM 대상으로 간다`() {
        val scope = newScope()
        val part = write(scope, "POST", "/parts", mapOf("number" to "NTF-1", "name" to "비밀 품목", "unit" to "EA"), scope.editor, 201)["id"].asText()
        val before = scope.version
        write(scope, "PUT", "/owners/PART/$part", mapOf("ownerId" to uid(scope.editor2)), scope.manager)
        val second = login()
        write(scope, "PUT", "/members/${uid(second)}", mapOf("role" to PdmRole.MANAGER), scope.manager)
        val scopeBefore = scope.version
        write(scope, "PUT", "/owners/SCOPE/${scope.id}", mapOf("ownerId" to uid(second)), scope.manager)
        // 본인에게 옮기면 알리지 않는다.
        write(scope, "PUT", "/owners/PART/$part", mapOf("ownerId" to uid(second)), second)

        assertThat(sent(scope.id)).containsExactlyInAnyOrder(
            Sent(uid(scope.editor2), "ASSIGNED", "PDM/PART/$part/v$before", "PDM/PART/$part"),
            Sent(uid(second), "ASSIGNED", "PDM/SCOPE/${scope.id}/v$scopeBefore", "PDM/SCOPE/${scope.id}"),
        )
    }

    @Test
    fun `업무가 롤백되면 대기 행도 알림도 남지 않는다`() {
        val p = newProject()
        val actor = users.findActiveActor(p.pm)!!
        val request = TicketCreateRequest(
            kind = TicketKind.ISSUE, title = "롤백", description = null, ownerId = uid(p.engineer), gateId = null,
            severity = TicketSeverity.HIGH, probability = null, impact = null, dueDate = null, blocking = false,
        )
        tx.executeWithoutResult {
            tickets.create(p.id, p.version, request, actor)
            assertThat(waiting(p.id)).isEqualTo(1)
            it.setRollbackOnly()
        }
        val url = submittable(p)
        call("POST", url, p.pm, p.version - 1, line(p.qa)).expect(409, "STALE_VERSION")
        assertThat(sent(p.id)).isEmpty()
        assertThat(count("select count(*) from pms_ticket where project_id = ?", p.id)).isZero()
    }

    @Test
    fun `적재는 업무 트랜잭션의 INSERT 한 건이고 트랜잭션 밖에서는 거부한다`() {
        val p = newProject()
        val ticket = ticket(p, p.pm)
        val actor = users.findActiveActor(p.pm)!!
        val audits = count("select count(*) from core_audit_log where scope_id = ?", p.id)
        val captured = sql.capture { write(p, "PATCH", "${p.path}/tickets/$ticket", mapOf("ownerId" to uid(p.engineer))) }
        val writeTx = captured.transactions().single { it.any { event -> event.isInsert } }
        assertThat(writeTx.first().isForUpdate && writeTx.first().touches("pms_project")).isTrue()
        assertThat(writeTx.filter { it.touches("core_notification_outbox") }.map { it.isInsert }).containsExactly(true)
        // 작업자의 SQL은 업무용 DataSource를 지나지 않는다.
        assertThat(captured.statements.filter { it.touches("core_notification") }).isEmpty()
        assertThat(captured.events.count { it.type == SqlEventType.ROLLBACK }).isZero()
        assertThat(sent(p.id)).hasSize(1)
        assertThat(count("select count(*) from core_audit_log where scope_id = ?", p.id)).isEqualTo(audits + 1)

        assertThatThrownBy { outbox.assigned(actor, null, uid(p.engineer), PmsRefs.ticket(ticket), PmsRefs.scope(p.id), 1) }
            .isInstanceOf(IllegalTransactionStateException::class.java)
    }

    @Test
    fun `긴 제목과 내용은 글자를 깨뜨리지 않고 자른다`() {
        fun row(title: String, message: String) = CoreNotificationOutbox("u", "k", "ASSIGNED", title, message, "PMS", "TASK", "t", "s", Instant.EPOCH)
        assertThat(row("가".repeat(201), "나".repeat(1001))).satisfies({
            assertThat(it.title).isEqualTo("가".repeat(200))
            assertThat(it.message).isEqualTo("나".repeat(1000))
        })
        assertThat(row("가".repeat(199) + "😀", "짧음").title).isEqualTo("가".repeat(199))
        assertThat(row("가".repeat(198) + "😀", "짧음").title).isEqualTo("가".repeat(198) + "😀")
    }

    @Test
    fun `목록은 본인 것만 최신순이고 건수는 1에서 100까지다`() {
        val me = login()
        val stranger = login()
        val base = now().minusSeconds(600)
        val ids = (0L..24L).map { i -> delivery(uid(me)).copy(createdAt = base.plusSeconds(i)).also(::enqueue).id }
        enqueue(delivery(uid(stranger)))
        await("전달") { unread(me) == 25 && unread(stranger) == 1 }

        assertThat(list(me).map { it["id"].asText() }).isEqualTo(ids.reversed().take(20))
        assertThat(list(me, "?limit=1").map { it["id"].asText() }).containsExactly(ids.last())
        assertThat(list(me, "?limit=100")).hasSize(25)
        val first = list(me, "?limit=1").single()
        assertThat(first.fieldNames().asSequence().toList()).containsExactlyInAnyOrder(
            "id", "category", "title", "message", "targetModule", "targetType", "targetId", "scopeId", "readAt", "createdAt",
        )
        assertThat(Instant.parse(first["createdAt"].asText())).isEqualTo(base.plusSeconds(24))
        assertThat(first["readAt"].isNull).isTrue()
        listOf("0", "101", "-1", "abc").forEach { limit ->
            val violation = call("GET", "/notifications?limit=$limit", me).expect(400, "INVALID_INPUT")["violations"].single()
            assertThat(violation["field"].asText()).isEqualTo("limit")
        }
    }

    @Test
    fun `읽음은 반복해도 처음 시각을 유지하고 남의 알림은 관리자에게도 404다`() {
        val me = login()
        val stranger = login()
        val admin = login(SystemRole.ADMIN)
        val mine = delivery(uid(me))
        val rest = List(3) { delivery(uid(me)) }
        val others = delivery(uid(stranger))
        (rest + mine + others).forEach(::enqueue)
        await("전달") { unread(me) == 4 && unread(stranger) == 1 }

        listOf(stranger, admin).forEach { call("POST", "/notifications/${mine.id}/read", it).expect(404, "NOT_FOUND") }
        listOf(UUID.randomUUID().toString(), mine.id.uppercase(), "unknown").forEach { call("POST", "/notifications/$it/read", me).expect(404, "NOT_FOUND") }
        assertThat(unread(me)).isEqualTo(4)
        assertThat(list(admin)).isEmpty()

        read("/notifications/${mine.id}/read", me)
        val readAt = list(me).single { it["id"].asText() == mine.id }["readAt"].asText()
        assertThat(Duration.between(Instant.parse(readAt), now()).abs()).isLessThan(Duration.ofMinutes(1))
        read("/notifications/${mine.id}/read", me)
        assertThat(unread(me)).isEqualTo(3)
        repeat(2) { read("/notifications/read-all", me) }
        assertThat(unread(me)).isZero()
        assertThat(list(me).single { it["id"].asText() == mine.id }["readAt"].asText()).isEqualTo(readAt)
        assertThat(list(me)).allMatch { !it["readAt"].isNull }
        assertThat(unread(stranger)).isEqualTo(1)
    }

    @Test
    fun `로그인하지 않으면 모두 401이다`() {
        listOf("GET" to "", "GET" to "/unread-count", "POST" to "/read-all", "POST" to "/${UUID.randomUUID()}/read").forEach { (method, path) ->
            call(method, "/notifications$path", null).expect(401, "UNAUTHENTICATED")
        }
    }

    @Test
    fun `로그인 세션의 읽음 처리는 CSRF 토큰이 있어야 한다`() {
        val me = login()
        val password = "Plm" + UUID.randomUUID().toString().take(8) + "7"
        auth.ensureCredentialIfAbsent(uid(me), password)
        val notification = delivery(uid(me)).also(::enqueue)
        await("전달") { unread(me) == 1 }
        val headers = mvc.post("/api/v1/auth/login") {
            contentType = MediaType.APPLICATION_JSON
            content = mapper.writeValueAsString(mapOf("login" to me, "password" to password))
        }.andExpect { status { isOk() } }.andReturn().response.getHeaders(HttpHeaders.SET_COOKIE)
        fun value(name: String) = headers.single { it.startsWith("$name=") }.substringAfter("=").substringBefore(";")
        fun send(path: String, csrf: String?) = mvc.post("/api/v1/notifications$path") {
            cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, value(AuthCookieSupport.SESSION_COOKIE)))
            csrf?.let { header(AuthCookieSupport.CSRF_HEADER, it) }
        }.andReturn().response.status

        listOf("/${notification.id}/read", "/read-all").forEach { path ->
            assertThat(send(path, null)).isEqualTo(403)
            assertThat(send(path, "wrong")).isEqualTo(403)
        }
        assertThat(unread(me)).isEqualTo(1)
        listOf("/${notification.id}/read", "/read-all").forEach { assertThat(send(it, value(AuthCookieSupport.CSRF_COOKIE))).isEqualTo(204) }
        assertThat(unread(me)).isZero()
    }

    @Test
    fun `화면의 사용자가 로그인한 사용자와 다르면 읽거나 바꾸지 않고 401이며 세션은 남는다`() {
        val old = login()
        val me = login()
        val password = "Plm" + UUID.randomUUID().toString().take(8) + "7"
        auth.ensureCredentialIfAbsent(uid(me), password)
        val notification = delivery(uid(me)).also(::enqueue)
        await("전달") { unread(me) == 1 }
        val session = auth.login(me, password)
        fun send(method: String, path: String, expected: String?, csrf: String = session.csrfToken) =
            mvc.request(HttpMethod.valueOf(method), "/api/v1$path") {
                cookie(Cookie(AuthCookieSupport.SESSION_COOKIE, session.sessionToken))
                header(AuthCookieSupport.CSRF_HEADER, csrf)
                expected?.let { header(NotificationController.EXPECTED_USER_HEADER, it) }
            }.andReturn().response
        val all = listOf("GET" to "", "GET" to "/unread-count", "POST" to "/${notification.id}/read", "POST" to "/read-all")

        listOf(uid(old), "", uid(me).uppercase(), "${uid(me)},${uid(old)}").forEach { expected ->
            all.forEach { (method, path) ->
                val reply = send(method, "/notifications$path", expected)
                assertThat(reply.status).describedAs("$method $path [$expected]").isEqualTo(401)
                assertThat(reply.contentAsString).contains("UNAUTHENTICATED").doesNotContain(notification.id)
            }
        }
        // 기존 CSRF 검사가 먼저다.
        assertThat(send("POST", "/notifications/read-all", uid(old), csrf = "wrong").status).isEqualTo(403)
        assertThat(unread(me)).isEqualTo(1)
        assertThat(send("GET", "/auth/me", null).status).isEqualTo(200)

        // 같은 사용자이거나 헤더가 없으면 그대로 처리한다.
        listOf(uid(me), null).forEach { expected ->
            all.forEach { (method, path) -> assertThat(send(method, "/notifications$path", expected).status).isEqualTo(if (method == "GET") 200 else 204) }
        }
        assertThat(unread(me)).isZero()
    }

    private fun list(login: String, query: String = ""): List<JsonNode> = call("GET", "/notifications$query", login).expect(200)["items"].toList()

    private fun unread(login: String): Int = call("GET", "/notifications/unread-count", login).expect(200)["count"].asInt()

    private fun read(path: String, login: String) {
        val reply = call("POST", path, login)
        assertThat(reply.status).isEqualTo(204)
        assertThat(reply.raw.contentAsByteArray).isEmpty()
    }
}
