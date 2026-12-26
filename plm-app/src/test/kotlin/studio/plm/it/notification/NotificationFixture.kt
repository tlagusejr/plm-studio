package studio.plm.it.notification

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.notification.NotificationDelivery
import studio.plm.it.pdm.PdmFixture
import java.time.Clock
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * 알림 통합 테스트 도구. 실제 업무 API로 사건을 만들고, 배경에서 도는 실제 작업자가 전달한 결과를 본다.
 *
 * 작업자를 끄지 않는다. 직접 다룰 대기 행은 다음 시각을 먼 뒤로 두어 배경 작업자가 건드리지 않게 한다.
 */
abstract class NotificationFixture : PdmFixture() {
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var tx: TransactionTemplate
    @Autowired lateinit var clock: Clock

    class Project(val id: String, val pm: String, val engineer: String, val qa: String, val director: String) {
        var version = 0L
        lateinit var gate: String
        val path get() = "/projects/$id"
    }

    data class Sent(val recipient: String, val category: String, val eventKey: String, val target: String)

    fun newProject(qa: String = login()): Project {
        val pm = login()
        val engineer = login()
        val director = login()
        val json = call(
            "POST", "/projects", pm, null,
            mapOf(
                "code" to "ntf-" + UUID.randomUUID().toString().take(10), "name" to "비밀 과제", "startDate" to "2027-01-01", "endDate" to "2027-12-31",
                "members" to listOf(engineer to "MEMBER", qa to "APPROVER", director to "APPROVER").map { (login, role) -> mapOf("userId" to uid(login), "role" to role) },
            ),
        ).expect(201)
        return Project(json["id"].asText(), pm, engineer, qa, director).also {
            it.version = json["projectVersion"].asLong()
            it.gate = call("GET", "${it.path}/gates", pm).expect(200)["items"][0]["id"].asText()
        }
    }

    fun write(p: Project, method: String, path: String, body: Any?, status: Int = 200, login: String = p.pm): JsonNode {
        val json = call(method, path, login, p.version, body).expect(status)
        p.version = json["projectVersion"].asLong()
        return json["result"]
    }

    fun ticket(p: Project, owner: String): String = write(
        p, "POST", "${p.path}/tickets",
        mapOf("kind" to "ISSUE", "title" to "비밀 이슈", "ownerId" to uid(owner), "severity" to "HIGH", "blocking" to false, "dueDate" to "2027-02-01"), 201,
    )["id"].asText()

    fun deliverable(p: Project, owner: String): String =
        write(p, "POST", "${p.path}/deliverables", mapOf("gateId" to p.gate, "title" to "비밀 산출물", "ownerId" to uid(owner), "required" to true), 201)["id"].asText()

    /** 상신 직전까지 만든 뒤 상신 주소를 돌려준다. 소유자가 PM 본인이라 담당 알림은 생기지 않는다. */
    fun submittable(p: Project): String {
        val url = "${p.path}/deliverables/${deliverable(p, p.pm)}/revisions"
        val revision = write(p, "POST", url, mapOf("fileName" to "file.pdf", "sizeBytes" to 5, "sha256" to "a".repeat(64)), 201)["id"].asText()
        return "$url/$revision/submit"
    }

    fun line(vararg logins: String) = mapOf("approverIds" to logins.map { uid(it) })

    /** PM이 산출물을 상신하고 결재 ID를 돌려준다. */
    fun submit(p: Project, vararg approvers: String): String = write(p, "POST", submittable(p), line(*approvers))["id"].asText()

    fun count(sql: String, vararg args: Any): Int = requireNotNull(jdbc.queryForObject(sql, Int::class.java, *args))

    fun waiting(scopeId: String) = count("select count(*) from core_notification_outbox where scope_id = ?", scopeId)

    fun delivered(scopeId: String) = count("select count(*) from core_notification where scope_id = ?", scopeId)

    /** 이 범위의 대기 행이 모두 전달된 뒤의 알림. 테스트 시계는 멈춰 있어 순서에는 뜻이 없다. */
    fun sent(scopeId: String): List<Sent> {
        await("대기 행 전달") { waiting(scopeId) == 0 }
        return jdbc.query(
            "select recipient_id, category, event_key, target_module, target_type, target_id from core_notification where scope_id = ?",
            { rs, _ -> Sent(rs.getString(1), rs.getString(2), rs.getString(3), "${rs.getString(4)}/${rs.getString(5)}/${rs.getString(6)}") },
            scopeId,
        )
    }

    fun await(what: String, seconds: Long = 20, done: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
        while (!done()) {
            check(System.nanoTime() < deadline) { "$what: ${seconds}초 안에 끝나지 않았습니다." }
            Thread.sleep(50)
        }
    }

    fun utc(at: Instant): LocalDateTime = LocalDateTime.ofInstant(at, ZoneOffset.UTC)

    fun now(): Instant = clock.instant().truncatedTo(ChronoUnit.MICROS)

    fun delivery(recipientId: String, scopeId: String = UUID.randomUUID().toString(), eventKey: String = "PMS/TASK/${UUID.randomUUID()}/v1") = NotificationDelivery(
        id = UUID.randomUUID().toString(), recipientId = recipientId, eventKey = eventKey, category = "ASSIGNED", title = "담당자로 지정되었습니다",
        message = "합성 알림", targetModule = "PMS", targetType = "TASK", targetId = UUID.randomUUID().toString(), scopeId = scopeId, createdAt = now(),
    )

    /** 대기 행을 바로 넣는다. [dueAt]이 지났으면 배경 작업자가 곧 가져간다. */
    fun enqueue(n: NotificationDelivery, dueAt: Instant = n.createdAt, attempts: Int = 0) {
        jdbc.update(
            "insert into core_notification_outbox (id, recipient_id, event_key, category, title, message, target_module, target_type, target_id, scope_id, " +
                "created_at, status, attempts, next_attempt_at, last_error) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, null)",
            n.id, n.recipientId, n.eventKey, n.category, n.title, n.message, n.targetModule, n.targetType, n.targetId, n.scopeId, utc(n.createdAt), attempts, utc(dueAt),
        )
    }

    fun pullForward(scopeId: String) = jdbc.update("update core_notification_outbox set next_attempt_at = ? where scope_id = ?", utc(now().minusSeconds(1)), scopeId)

    /** 이 범위의 알림 저장만 DB가 거부하게 한 동안 [block]을 실행한다. */
    fun rejecting(scopeId: String, block: (allow: () -> Unit) -> Unit) {
        val name = "ck_test_" + UUID.randomUUID().toString().take(8)
        var active = true
        jdbc.execute("alter table core_notification add constraint $name check (scope_id <> '$scopeId')")
        fun allow() {
            if (active) jdbc.execute("alter table core_notification drop constraint $name")
            active = false
        }
        try {
            block(::allow)
        } finally {
            allow()
        }
    }

    fun outboxRow(scopeId: String): Map<String, Any?> = jdbc.queryForMap(
        "select id, status, attempts, next_attempt_at, last_error from core_notification_outbox where scope_id = ?", scopeId,
    )

    fun assertNoSecret(text: String) = assertThat(text).doesNotContain("비밀")
}
