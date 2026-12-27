package studio.plm.it.admin

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.awaitility.Awaitility.await
import org.junit.jupiter.api.Test
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.SystemRole
import studio.plm.it.project.GateObserver
import studio.plm.it.project.GatePdmTargetFixture
import studio.plm.it.project.Reply
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import java.time.Duration
import java.util.UUID

/**
 * 권한 매트릭스의 모든 행 × 역할을 실제 업무 요청과 대조한다.
 *
 * 각 칸에 "되는 요청"과 "거절되는 요청"을 넣는다. 되는 요청만 있으면 ALLOW, 거절만 있으면 DENY, 둘 다 있으면 CONDITIONAL이어야 한다.
 * 되는 요청은 정한 성공 상태까지 확인하고, 거절된 요청은 403과 함께 모든 업무 자료와 감사가 그대로인지 확인한다.
 */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class PermissionMatrixHttpTest : GatePdmTargetFixture() {
    private inner class Cell {
        var allowed = 0
        var denied = 0

        fun ok(status: Int = 200, request: () -> Reply): JsonNode = request().expect(status).also { allowed++ }

        /** 준비 자료는 [request] 밖에서 만든다. [code]가 NOT_FOUND인 경우는 볼 수 없는 대상의 존재를 숨기는 거절이다. */
        fun no(code: String = "FORBIDDEN", request: () -> Reply) {
            awaitPreparedNotifications()
            val before = businessData()
            val json = request().expect(if (code == "FORBIDDEN") 403 else 404)
            assertThat(json["code"].asText()).isEqualTo(code)
            assertThat(businessData()).describedAs("거절된 요청이 자료나 감사를 바꿨다").isEqualTo(before)
            denied++
        }
    }

    /** 표 하나를 모두 대조한다. 빠뜨린 칸이 있으면 실패한다. */
    private inner class Table(key: String) {
        private val table = get("/admin/permissions/matrix", login(SystemRole.ADMIN))["tables"].single { it["key"].asText() == key }
        private val expected = table["rows"].flatMap { row -> row["cells"].map { row["key"].asText() to it["role"].asText() } }
        private val checked = mutableListOf<Pair<String, String>>()

        fun cell(row: String, role: String, requests: Cell.() -> Unit) {
            val cell = Cell().apply(requests)
            val shown = table["rows"].single { it["key"].asText() == row }["cells"].single { it["role"].asText() == role }
            val actual = if (cell.denied == 0) "ALLOW" else if (cell.allowed == 0) "DENY" else "CONDITIONAL"
            assertThat(cell.allowed + cell.denied).isPositive()
            assertThat(shown["decision"].asText()).describedAs("$row × $role").isEqualTo(actual)
            assertThat(shown["condition"].textValue().isNullOrBlank()).describedAs("$row × $role 조건").isEqualTo(actual != "CONDITIONAL")
            checked += row to role
        }

        fun finish() = assertThat(checked).containsExactlyInAnyOrderElementsOf(expected)
    }

    /** 값을 돌려주는 테스트 메서드는 JUnit이 실행하지 않으므로 Unit이어야 한다. */
    private fun matrix(key: String, block: Table.() -> Unit) {
        Table(key).run { block(); finish() }
    }

    /** 세션과 이행 이력을 뺀 모든 테이블. 새 테이블이 생기면 저절로 들어온다. */
    private val tables by lazy {
        jdbc.queryForList("select table_name from information_schema.tables where table_schema = 'public'", String::class.java)
            .map { it.lowercase() }.filter { it.matches(Regex("(core|pms|pdm)_.*")) && it != "core_auth_session" }
            .also { assertThat(it).contains("core_audit_log", "pms_project", "pdm_scope") }
    }

    private fun businessData(): Map<String, Any> = tables.associateWith { table ->
        jdbc.queryForList("select * from $table").map { it.toString() }.sorted()
    }

    /**
     * 앞선 정상 요청이 남긴 알림을 작업자가 모두 옮길 때까지 기다린다.
     *
     * 작업자는 요청과 별개로 대기 행을 옮긴다. 거절 전후 비교 사이에 옮기면 거절된 요청이 자료를 바꾼 것처럼 보인다.
     * 비교는 그대로 두고 준비만 마친다. 제한 시간 안에 옮기지 못하거나 옮긴 내용이 대기 행과 다르면 실패한다. 알림 표가 없으면 기다릴 것도 없다.
     */
    private fun awaitPreparedNotifications() {
        val outbox = "core_notification_outbox"
        val inbox = "core_notification"
        if (outbox !in tables && inbox !in tables) return
        assertThat(tables).describedAs("알림 표는 둘 다 있어야 한다").contains(outbox, inbox)
        fun rows(table: String) = jdbc.queryForList(
            "select id, recipient_id, event_key, category, title, message, target_module, target_type, target_id, scope_id, created_at from $table",
        )
        val prepared = rows(outbox)
        if (prepared.isEmpty()) return
        await("준비 알림 전달").atMost(Duration.ofSeconds(5)).until { rows(outbox).isEmpty() }
        assertThat(rows(inbox)).describedAs("전달된 준비 알림").containsOnlyOnceElementsOf(prepared)
    }

    private fun short() = UUID.randomUUID().toString().take(8)

    // ---- 프로젝트 요청. 항상 지금 버전을 보내므로 거절의 이유는 버전이 아니다. ----
    private fun now() = jdbc.queryForObject("select version from pms_project where id=?", Long::class.java, id)!!.also { version = it }
    private fun p(login: String, method: String, suffix: String, body: Any? = emptyMap<String, Any>()) = call(method, path + suffix, login, now(), body)
    private fun made(login: String, method: String, suffix: String, body: Any?, status: Int = 201) = p(login, method, suffix, body).expect(status)["result"]
    private fun decide(login: String, approval: String, action: String, v: Long = now()) =
        call("POST", "/approvals/$approval/$action", login, v, mapOf("comment" to "합성 의견"))

    private fun member(role: String): String = login().also { made(pm, "PUT", "/members/${uid(it)}", mapOf("role" to role), 200) }
    private fun taskBody(title: String = "작업", assignee: String? = null, parent: String? = null) = mapOf(
        "title" to title, "sortNo" to 1, "parentId" to parent, "assigneeId" to assignee?.let(::uid), "startDate" to "2027-01-01", "endDate" to "2027-01-10",
    )
    private fun taskOf(assignee: String, parent: String? = null) = made(pm, "POST", "/tasks", taskBody(assignee = assignee, parent = parent))["id"].asText()
    private fun deliverableBody(owner: String) = mapOf("gateId" to gate, "title" to "산출물", "ownerId" to uid(owner), "required" to false)
    private fun deliverableOf(owner: String) = made(pm, "POST", "/deliverables", deliverableBody(owner))["id"].asText()
    private val file = mapOf("fileName" to "file.pdf", "sizeBytes" to 5, "sha256" to "a".repeat(64))
    private fun ticketBody(owner: String, blocking: Boolean = false) =
        mapOf("kind" to "ISSUE", "title" to "티켓", "ownerId" to uid(owner), "gateId" to null, "severity" to "LOW", "blocking" to blocking)
    private fun ticketOf(owner: String) = made(pm, "POST", "/tickets", ticketBody(owner))["id"].asText()

    /** [login]이 산출물 개정을 상신한 결재. */
    private fun requestBy(login: String, vararg approvers: String = arrayOf(qa)): String {
        val deliverable = deliverableOf(if (login == engineer) engineer else pm)
        val revision = made(login, "POST", "/deliverables/$deliverable/revisions", file)["id"].asText()
        return made(login, "POST", "/deliverables/$deliverable/revisions/$revision/submit", mapOf("approverIds" to approvers.map(::uid)), 200)["id"].asText()
    }

    // ---- 채번 요청. 규칙은 이 테스트의 PDM 범위에만 둔다. ----
    private fun ruleBody(target: String, digits: Int = 4) =
        mapOf("targetType" to target, "scopeId" to pdm.id, "prefix" to "P", "datePattern" to "NONE", "seqDigits" to digits, "separator" to "-")
    private fun createRule(login: String, target: String) = call("POST", "/admin/numbering-rules", login, null, ruleBody(target))
    private fun issue(login: String, target: String) = call("POST", "/numbering/next/$target", login, null, mapOf("scopeId" to pdm.id))

    @Test
    fun `시스템 역할`() = matrix("SYSTEM") {
        val admin = login(SystemRole.ADMIN)
        val user = login()
        val adminPaths = listOf("/users", "/audit", "/audit/search", "/permissions/matrix", "/settings", "/code-groups", "/cache/stats", "/monitoring/summary")
        fun newUser(login: String) = call("POST", "/admin/users", login, null, mapOf("login" to UUID.randomUUID().toString(), "displayName" to "합성", "systemRole" to "USER"))
        cell("ADMIN_ACCESS", "ADMIN") {
            adminPaths.forEach { ok { call("GET", "/admin$it", admin, null) } }
            ok(201) { newUser(admin) }
        }
        cell("ADMIN_ACCESS", "USER") {
            adminPaths.forEach { no { call("GET", "/admin$it", user, null) } }
            no { newUser(user) }
        }
        val rule = createRule(admin, "PART").expect(201)
        fun updateRule(login: String) = call("PUT", "/admin/numbering-rules/${rule["id"].asText()}", login, rule["version"].asLong(), ruleBody("PART", digits = 5))
        cell("NUMBERING_RULES", "USER") {
            no { call("GET", "/admin/numbering-rules", user, null) }
            no { createRule(user, "DOCUMENT") }
            no { updateRule(user) }
        }
        cell("NUMBERING_RULES", "ADMIN") {
            ok { call("GET", "/admin/numbering-rules", admin, null) }
            ok(201) { createRule(admin, "DOCUMENT") }
            ok { updateRule(admin) }
        }
        for ((role, login) in listOf("ADMIN" to admin, "USER" to user)) {
            cell("SCOPE_CREATE", role) {
                ok(201) { call("POST", "/projects", login, null, mapOf("code" to "n-${short()}", "name" to "신규", "startDate" to "2027-01-01", "endDate" to "2027-12-31")) }
                ok(201) { call("POST", "/pdm/scopes", login, null, mapOf("code" to "s-${short()}", "name" to "범위")) }
            }
            val reads = listOf(path, "$path/gates", "$path/audit", pdm.path, "${pdm.path}/parts", "${pdm.path}/audit")
            cell("NON_MEMBER_READ", role) { reads.forEach { url -> if (role == "ADMIN") ok { call("GET", url, login, null) } else no { call("GET", url, login, null) } } }
            cell("NON_MEMBER_WRITE", role) {
                no { p(login, "PATCH", "", mapOf("name" to "바꿈")) }
                no { p(login, "POST", "/tasks", taskBody()) }
                no { s(login, "POST", "/parts", partBody()) }
                no { s(login, "PUT", "/owner-change-rule", mapOf("rule" to "MANAGER_ONLY")) }
                // 활성 규칙이 있으므로 거절의 이유는 규칙이 아니라 역할이다.
                no { issue(login, "PART") }
            }
        }
        // 같은 ADMIN도 멤버 역할을 받으면 그 역할만큼 쓴다.
        made(pm, "PUT", "/members/${uid(admin)}", mapOf("role" to "PM"), 200)
        made(admin, "PATCH", "", mapOf("name" to "멤버가 된 관리자"), 200)
    }

    @Test
    fun `프로젝트 역할`() = matrix("PROJECT") {
        val roles = mapOf("PM" to pm, "MEMBER" to engineer, "APPROVER" to qa, "VIEWER" to viewer)
        val others = roles - "PM"
        for ((role, login) in roles) cell("PROJECT_READ", role) {
            listOf("", "/members", "/gates", "/wbs", "/deliverables", "/tickets", "/audit", "/gates/$gate/pdm-targets").forEach { ok { call("GET", path + it, login, null) } }
        }

        val pm2 = member("PM")
        val candidate = login()
        fun edit(login: String) = listOf<() -> Reply>(
            { p(login, "PATCH", "", mapOf("name" to "새 이름")) },
            { p(login, "PUT", "/members/${uid(candidate)}", mapOf("role" to "VIEWER")) },
            { p(login, "DELETE", "/members/${uid(candidate)}") },
            { p(login, "PUT", "/owner", mapOf("ownerId" to uid(pm2))) },
        )
        for ((role, login) in others) cell("PROJECT_EDIT", role) {
            // 삭제할 멤버가 있어야 404가 아니라 권한으로 거절된다.
            edit(login).filterIndexed { i, _ -> i != 2 }.forEach { no(request = it) }
            no { p(login, "DELETE", "/members/${uid(pm2)}") }
        }
        cell("PROJECT_EDIT", "PM") { edit(pm).forEach { ok(request = it) } }

        for ((role, login) in others) {
            val task = taskOf(login)
            val next = taskOf(login)
            cell("TASK_STRUCTURE", role) {
                no { p(login, "POST", "/tasks", taskBody()) }
                no { p(login, "PATCH", "/tasks/$task", mapOf("title" to "바꿈")) }
                no { p(login, "DELETE", "/tasks/$task") }
                no { p(login, "POST", "/dependencies", mapOf("predecessorId" to task, "successorId" to next)) }
            }
        }
        cell("TASK_STRUCTURE", "PM") {
            val task = ok(201) { p(pm, "POST", "/tasks", taskBody()) }["result"]["id"].asText()
            ok { p(pm, "PATCH", "/tasks/$task", mapOf("title" to "바꿈", "sortNo" to 2)) }
            ok { p(pm, "DELETE", "/tasks/$task") }
        }

        fun progress(login: String, task: String, extra: Map<String, Any> = emptyMap()) = p(login, "PATCH", "/tasks/$task", mapOf("progress" to 30) + extra)
        cell("TASK_PROGRESS", "PM") { ok { progress(pm, taskOf(engineer)) } }
        cell("TASK_PROGRESS", "MEMBER") {
            val own = taskOf(engineer)
            ok { progress(engineer, own) }
            val foreign = taskOf(pm)
            no { progress(engineer, foreign) }
            no { progress(engineer, own, mapOf("title" to "함께 바꿈")) }
            val group = taskOf(engineer).also { taskOf(engineer, parent = it) }
            no { progress(engineer, group) }
        }
        for (role in listOf("APPROVER", "VIEWER")) cell("TASK_PROGRESS", role) {
            val own = taskOf(roles.getValue(role))
            no { progress(roles.getValue(role), own) }
        }

        for ((role, login) in others) {
            val own = deliverableOf(if (role == "MEMBER") login else pm)
            cell("DELIVERABLE_MANAGE", role) {
                no { p(login, "POST", "/deliverables", deliverableBody(engineer)) }
                no { p(login, "PATCH", "/deliverables/$own", mapOf("title" to "바꿈")) }
            }
        }
        cell("DELIVERABLE_MANAGE", "PM") {
            val created = ok(201) { p(pm, "POST", "/deliverables", deliverableBody(engineer)) }["result"]["id"].asText()
            ok { p(pm, "PATCH", "/deliverables/$created", mapOf("title" to "바꿈")) }
        }

        fun revise(login: String, deliverable: String) = p(login, "POST", "/deliverables/$deliverable/revisions", file)
        fun submit(login: String, deliverable: String, revision: String) =
            p(login, "POST", "/deliverables/$deliverable/revisions/$revision/submit", line())
        for ((role, login) in roles) {
            val othersDeliverable = deliverableOf(if (role == "PM") engineer else pm)
            cell("DELIVERABLE_REVISION", role) {
                if (role == "PM" || role == "MEMBER") {
                    val target = if (role == "PM") othersDeliverable else deliverableOf(login)
                    val revision = ok(201) { revise(login, target) }["result"]["id"].asText()
                    ok { submit(login, target, revision) }
                }
                if (role != "PM") {
                    val revision = revise(pm, othersDeliverable).expect(201)["result"]["id"].asText()
                    no { revise(login, othersDeliverable) }
                    no { submit(login, othersDeliverable, revision) }
                }
            }
        }

        fun ticket(login: String, owner: String, blocking: Boolean = false) = p(login, "POST", "/tickets", ticketBody(owner, blocking))
        cell("TICKET_CREATE", "PM") {
            val blocker = ok(201) { ticket(pm, engineer, blocking = true) }["result"]["id"].asText()
            made(pm, "PATCH", "/tickets/$blocker", mapOf("blocking" to false), 200)
        }
        cell("TICKET_CREATE", "MEMBER") {
            ok(201) { ticket(engineer, engineer) }
            no { ticket(engineer, pm) }
            no { ticket(engineer, engineer, blocking = true) }
        }
        for (role in listOf("APPROVER", "VIEWER")) cell("TICKET_CREATE", role) { no { ticket(roles.getValue(role), roles.getValue(role)) } }

        fun patch(login: String, ticket: String, body: Map<String, Any?>) = p(login, "PATCH", "/tickets/$ticket", body)
        cell("TICKET_UPDATE", "PM") {
            ok { patch(pm, ticketOf(engineer), mapOf("title" to "바꿈", "ownerId" to uid(pm), "gateId" to gate)) }
        }
        cell("TICKET_UPDATE", "MEMBER") {
            val own = ticketOf(engineer)
            ok { patch(engineer, own, mapOf("title" to "바꿈", "status" to "IN_PROGRESS")) }
            val foreign = ticketOf(pm)
            no { patch(engineer, foreign, mapOf("title" to "바꿈")) }
            no { patch(engineer, own, mapOf("ownerId" to uid(pm))) }
            no { patch(engineer, own, mapOf("blocking" to true)) }
            no { patch(engineer, own, mapOf("gateId" to gate)) }
        }
        for (role in listOf("APPROVER", "VIEWER")) cell("TICKET_UPDATE", role) {
            val own = ticketOf(roles.getValue(role))
            no { patch(roles.getValue(role), own, mapOf("title" to "바꿈")) }
        }

        val qa2 = member("APPROVER")
        val undesignated = member("APPROVER")
        val request = requestBy(engineer, qa, qa2)
        for (role in listOf("PM", "MEMBER", "VIEWER")) cell("PROJECT_DECIDE", role) {
            for (action in listOf("approve", "reject")) no { decide(roles.getValue(role), request, action) }
        }
        cell("PROJECT_DECIDE", "APPROVER") {
            for (action in listOf("approve", "reject")) {
                no { decide(undesignated, request, action) }
                no { decide(qa2, request, action) }
            }
            ok { decide(qa, request, "approve") }
            no { decide(qa, request, "approve") }
            ok { decide(qa2, request, "reject") }
        }

        val foreign = requestBy(pm)
        val foreignToPm = requestBy(engineer)
        for ((role, login) in roles) {
            // APPROVER와 VIEWER는 상신할 수 없으므로 PM일 때 상신하고 역할이 바뀐 사람으로 확인한다.
            val requester = if (role == "PM" || role == "MEMBER") login else member("PM")
            val own = requestBy(requester)
            if (requester != login) made(pm, "PUT", "/members/${uid(requester)}", mapOf("role" to role), 200)
            cell("PROJECT_WITHDRAW", role) {
                no { decide(requester, if (role == "PM") foreignToPm else foreign, "withdraw") }
                ok { decide(requester, own, "withdraw") }
            }
        }

        for ((role, login) in others) cell("PROJECT_CANCEL", role) { no { p(login, "POST", "/cancel", mapOf("reason" to "합성")) } }
        listOf(foreign, foreignToPm).forEach { made(qa, it) }
        gateCells(roles)
        // 앞에서 상신한 결재가 남아 있으면 취소가 409이므로 새 프로젝트에서 확인한다.
        newProject()
        val heir = member("PM")
        made(pm, "PUT", "/owner", mapOf("ownerId" to uid(heir)), 200)
        cell("PROJECT_CANCEL", "PM") {
            no { p(pm, "POST", "/cancel", mapOf("reason" to "합성")) }
            ok { p(heir, "POST", "/cancel", mapOf("reason" to "합성")) }
        }
    }

    /** 남은 결재를 반려해 정리한다. */
    private fun made(approver: String, approval: String) = decide(approver, approval, "reject").expect(200)

    /** 게이트 상신은 근거가 갖춰진 새 프로젝트에서 확인하고 원래 프로젝트로 돌아온다. */
    private fun Table.gateCells(roles: Map<String, String>) {
        val original = id to gate
        val part = pdm.releasedPart()
        val later = pdm.releasedPart()
        fun assignment(login: String, item: Item) = p(login, "POST", "/gates/$gate/pdm-targets", item.body)
        fun submitGate(login: String) = p(login, "POST", "/gates/$gate/submit", line())

        newProject()
        prepareEvidence()
        for ((role, login) in roles - "PM") cell("GATE_SUBMIT", role) {
            // PDM 범위의 멤버여도 프로젝트 역할이 PM이 아니면 거절된다.
            pdm.member(login, "VIEWER")
            no { assignment(login, part) }
            no { submitGate(login) }
        }
        cell("GATE_SUBMIT", "PM") {
            val outsidePm = member("PM")
            no("NOT_FOUND") { assignment(outsidePm, part) }
            val target = ok(201) { assignment(pm, part) }["result"]["id"].asText()
            ok(201) { assignment(pm, later) }
            no("NOT_FOUND") { p(outsidePm, "DELETE", "/gates/$gate/pdm-targets/$target") }
            no { submitGate(outsidePm) }
            ok { submitGate(pm) }

            // 지정한 대상이 없으면 PDM 멤버가 아닌 PM도 상신한다.
            newProject()
            prepareEvidence()
            made(pm, "PUT", "/members/${uid(outsidePm)}", mapOf("role" to "PM"), 200)
            ok { submitGate(outsidePm) }
        }
        id = original.first
        gate = original.second
    }

    // ---- PDM 요청 ----
    private fun s(login: String, method: String, suffix: String, body: Any? = null) = call(method, pdm.path + suffix, login, pdm.version, body)
    private fun built(login: String, method: String, suffix: String, body: Any?, status: Int = 201) = s(login, method, suffix, body).expect(status)["result"]
    private fun partBody() = mapOf("number" to "P-${short()}", "name" to "품목", "unit" to "EA")
    private fun JsonNode.id() = this["id"].asText()
    private fun JsonNode.revisionId() = this["revision"]["revisionId"].asText()
    private fun partOf(login: String) = built(login, "POST", "/parts", partBody())
    private fun ecoItems(part: JsonNode) =
        mapOf("title" to "변경", "items" to listOf(mapOf("entityType" to "PART", "entityId" to part.id(), "toRevisionId" to part.revisionId())))

    /** [login]의 품목이 담긴 ECO 초안. */
    private fun ecoOf(login: String): String =
        built(login, "POST", "/ecos", mapOf("number" to "E-${short()}", "title" to "변경")).id().also { built(login, "PUT", "/ecos/$it", ecoItems(partOf(login)), 200) }
    private fun submitEco(login: String, eco: String, vararg approvers: String) = s(login, "POST", "/ecos/$eco/submit", mapOf("approverIds" to approvers.map(::uid)))
    private fun pdmRequest(login: String, vararg approvers: String) = submitEco(login, ecoOf(login), *approvers).expect(200)["result"]["lastApprovalId"].asText()

    @Test
    fun `PDM 역할`() = matrix("PDM") {
        fun pdmMember(role: String) = login().also { pdm.member(it, role) }
        val editor = pdmMember("EDITOR")
        val viewerOfPdm = pdmMember("VIEWER")
        val approver = pdm.approver
        val approver2 = pdmMember("APPROVER")
        val roles = mapOf("MANAGER" to pdm.manager, "EDITOR" to editor, "APPROVER" to approver, "VIEWER" to viewerOfPdm)
        val readers = roles.filterKeys { it == "APPROVER" || it == "VIEWER" }
        val editors = roles - readers.keys

        for ((role, login) in roles) cell("PDM_READ", role) {
            listOf("", "/members", "/parts", "/boms", "/documents", "/ecrs", "/ecos", "/ecns", "/audit").forEach { ok { call("GET", pdm.path + it, login, null) } }
        }

        for ((role, login) in roles) {
            val root = partOf(pdm.manager)
            val document = built(pdm.manager, "POST", "/documents", mapOf("number" to "D-${short()}", "title" to "문서")).id()
            val creations = listOf<Pair<Int, () -> Reply>>(
                201 to { s(login, "POST", "/parts", partBody()) },
                201 to { s(login, "POST", "/boms", mapOf("rootPartId" to root.id(), "rootPartRevisionId" to root.revisionId())) },
                201 to { s(login, "POST", "/documents", mapOf("number" to "D-${short()}", "title" to "문서")) },
                201 to { s(login, "POST", "/ecrs", mapOf("number" to "R-${short()}", "title" to "요청", "reason" to "합성 사유")) },
                201 to { s(login, "POST", "/ecos", mapOf("number" to "E-${short()}", "title" to "변경")) },
                200 to { s(login, "POST", "/documents/$document/checkout") },
            )
            cell("PDM_CREATE", role) { creations.forEach { (status, request) -> if (role in editors) ok(status, request) else no(request = request) } }
        }

        val targets = listOf("PART", "DOCUMENT", "ECR", "ECO")
        val ruleAdmin = login(SystemRole.ADMIN)
        targets.forEach { createRule(ruleAdmin, it).expect(201) }
        for ((role, login) in roles) cell("NUMBERING_ISSUE", role) {
            targets.forEach { target -> if (role in editors) ok { issue(login, target) } else no { issue(login, target) } }
        }

        /** [owner]의 초안을 [login]이 고치고 상신하는 요청. */
        fun drafts(login: String, owner: String): List<() -> Reply> {
            val part = partOf(owner)
            val root = partOf(owner)
            val bom = built(owner, "POST", "/boms", mapOf("rootPartId" to root.id(), "rootPartRevisionId" to root.revisionId())).id()
            val document = built(owner, "POST", "/documents", mapOf("number" to "D-${short()}", "title" to "문서")).id()
            val ecr = built(owner, "POST", "/ecrs", mapOf("number" to "R-${short()}", "title" to "요청", "reason" to "합성 사유")).id()
            val eco = ecoOf(owner)
            return listOf(
                { s(login, "PUT", "/parts/${part.id()}", mapOf("name" to "바꿈", "unit" to "EA")) },
                { s(login, "PUT", "/boms/$bom", mapOf("rootPartRevisionId" to root.revisionId(), "lines" to emptyList<Any>())) },
                { s(login, "PUT", "/documents/$document", mapOf("title" to "바꿈")) },
                { s(login, "PUT", "/ecrs/$ecr", mapOf("title" to "바꿈", "reason" to "합성 사유", "items" to emptyList<Any>())) },
                { submitEco(login, eco, approver) },
            )
        }
        for ((role, login) in roles) cell("PDM_DRAFT", role) {
            val other = if (role == "MANAGER") editor else pdm.manager
            drafts(login, other).forEach { no(request = it) }
            if (role in editors) drafts(login, login).forEach { ok(request = it) }
        }

        fun transfer(login: String, part: JsonNode, to: String) = s(login, "PUT", "/owners/PART/${part.id()}", mapOf("ownerId" to uid(to)))
        fun rule(value: String) = built(pdm.manager, "PUT", "/owner-change-rule", mapOf("rule" to value), 200)
        cell("PDM_OWNER_CHANGE", "MANAGER") {
            for (value in listOf("MANAGER_ONLY", "MANAGER_AND_OWNER")) {
                rule(value)
                ok { transfer(pdm.manager, partOf(editor), pdm.manager) }
            }
        }
        cell("PDM_OWNER_CHANGE", "EDITOR") {
            val own = partOf(editor)
            val foreign = partOf(pdm.manager)
            rule("MANAGER_ONLY")
            no { transfer(editor, own, pdm.manager) }
            rule("MANAGER_AND_OWNER")
            no { transfer(editor, foreign, editor) }
            ok { transfer(editor, own, pdm.manager) }
        }
        for ((role, login) in readers) cell("PDM_OWNER_CHANGE", role) {
            val part = partOf(pdm.manager)
            no { transfer(login, part, editor) }
        }

        for ((role, login) in roles) {
            val target = pdmMember("VIEWER")
            cell("PDM_MEMBERS", role) {
                listOf<() -> Reply>(
                    { s(login, "PUT", "/members/${uid(target)}", mapOf("role" to "APPROVER")) },
                    { s(login, "DELETE", "/members/${uid(target)}") },
                    { s(login, "PUT", "/owner-change-rule", mapOf("rule" to "MANAGER_ONLY")) },
                ).forEach { if (role == "MANAGER") ok(request = it) else no(request = it) }
            }
        }

        val request = pdmRequest(editor, approver, approver2)
        val undesignated = pdmMember("APPROVER")
        for (role in listOf("MANAGER", "EDITOR", "VIEWER")) cell("PDM_DECIDE", role) {
            for (action in listOf("approve", "reject")) no { decide(roles.getValue(role), request, action, pdm.version) }
        }
        cell("PDM_DECIDE", "APPROVER") {
            for (action in listOf("approve", "reject")) {
                no { decide(undesignated, request, action, pdm.version) }
                no { decide(approver2, request, action, pdm.version) }
            }
            ok { decide(approver, request, "approve", pdm.version) }
            no { decide(approver, request, "approve", pdm.version) }
            ok { decide(approver2, request, "reject", pdm.version) }
        }

        for ((role, login) in editors) {
            val foreign = pdmRequest(if (role == "MANAGER") editor else pdm.manager, approver)
            val own = pdmRequest(login, approver)
            cell("PDM_WITHDRAW", role) {
                no { decide(login, foreign, "withdraw", pdm.version) }
                ok { decide(login, own, "withdraw", pdm.version) }
            }
        }
        for (role in readers.keys) cell("PDM_WITHDRAW", role) {
            // 상신자의 강등은 API가 막는다. 이미 강등된 상태를 만들어 본인이 상신한 결재도 회수할 수 없음을 확인한다.
            val demoted = pdmMember("EDITOR")
            val own = pdmRequest(demoted, approver)
            assertThat(jdbc.update("update pdm_scope_member set member_role = ? where scope_id = ? and user_id = ?", role, pdm.id, uid(demoted))).isEqualTo(1)
            no { decide(demoted, own, "withdraw", pdm.version) }
        }
    }
}
