package studio.plm.it.project

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.core.annotation.Order
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request
import org.springframework.transaction.event.TransactionalEventListener
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.PlmException
import studio.plm.core.gate.*
import studio.plm.core.revision.*
import studio.plm.core.user.UserService
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.pms.api.fake.SwitchableApprovalScopeProbe
import studio.plm.pms.api.*
import studio.plm.pms.api.fake.FakeQualityRead
import java.util.UUID
import java.util.concurrent.*

@Order(1)
class GateObserver : GatePassParticipant {
    val events = CopyOnWriteArrayList<GatePassedEvent>()
    var failGate: String? = null

    override fun participate(context: GatePassContext): GatePassContext {
        check(context.gateId != failGate) { "참여자 실패" }
        return context
    }

    @TransactionalEventListener
    fun committed(event: GatePassedEvent) {
        events.add(event)
    }
}

data class Reply(val status: Int, val json: JsonNode) {
    fun expect(expected: Int): JsonNode {
        assertThat(status).describedAs(json.toString()).isEqualTo(expected)
        return json
    }
}

abstract class ProjectFixture {
    @Autowired lateinit var sql: SqlCountCapture
    @Autowired lateinit var probe: SwitchableApprovalScopeProbe
    @Autowired lateinit var mvc: MockMvc
    @Autowired lateinit var mapper: ObjectMapper
    @Autowired lateinit var users: UserService
    @Autowired lateinit var quality: QualityRead
    @Autowired lateinit var events: GateObserver
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var tx: TransactionTemplate
    @Autowired lateinit var access: ProjectAccess
    @Autowired lateinit var revisions: CoreRevisionRepository
    @Autowired lateinit var lifecycle: RevisionService
    @Autowired lateinit var baselines: BaselineQueryService
    @Autowired lateinit var audit: AuditLogService

    lateinit var pm: String
    lateinit var qa: String
    lateinit var engineer: String
    lateinit var viewer: String
    lateinit var outsider: String
    lateinit var id: String
    lateinit var gate: String
    lateinit var approval: String
    val path get() = "/projects/$id"
    var version = 0L
    fun uid(login: String) = users.findActiveActor(login)!!.userId

    @BeforeEach
    fun setup() {
        fun user() = users.create(UUID.randomUUID().toString(), "사용자").login
        pm = user()
        qa = user()
        engineer = user()
        viewer = user()
        outsider = user()
        newProject()
    }

    fun newProject() {
        val code = "npd-" + UUID.randomUUID().toString().take(10)
        val project = call("POST", "/projects", pm, null, mapOf(
            "code" to code, "name" to "신규", "startDate" to "2027-01-01", "endDate" to "2027-12-31",
            "members" to listOf(qa to "APPROVER", engineer to "MEMBER", viewer to "VIEWER").map {
                mapOf("userId" to uid(it.first), "role" to it.second)
            },
        )).expect(201)
        id = project["id"].asText()
        version = project["projectVersion"].asLong()
        assertThat(project["code"].asText()).isEqualTo(code.uppercase())
        gate = get("$path/gates")["items"][0]["id"].asText()
    }

    fun call(method: String, url: String, login: String? = pm, v: Long? = version, body: Any? = null): Reply {
        val req = request(HttpMethod.valueOf(method), "/api/v1$url")
        if (login != null) req.header("X-Demo-User", login)
        if (v != null) req.header("If-Match", "\"$v\"")
        if (body != null) req.contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body))
        val response = mvc.perform(req).andReturn().response
        return Reply(response.status, mapper.readTree(response.contentAsByteArray))
    }

    fun get(url: String, login: String = pm) = call("GET", url, login, null).expect(200)

    fun write(url: String, body: Any, status: Int = 201, method: String = "POST", login: String = pm): JsonNode {
        val json = call(method, url, login, version, body).expect(status)
        assertThat(json["projectVersion"].asLong()).isEqualTo(version + 1)
        version++
        return json["result"]
    }

    fun task(title: String = "작업", parent: String? = null): String =
        write("$path/tasks", mapOf("title" to title, "parentId" to parent, "sortNo" to 1, "assigneeId" to uid(engineer),
            "startDate" to "2027-01-01", "endDate" to "2027-01-10"))["id"].asText()

    fun line() = mapOf("approverIds" to listOf(uid(qa)))

    fun prepareEvidence() {
        val fake = quality as? FakeQualityRead
        if (fake != null) {
            // Standalone W2 only. The actual core revision and Baseline services still run.
            val slot = UUID.randomUUID().toString()
            val actor = users.findActiveActor(pm)!!
            tx.executeWithoutResult {
                val rev = revisions.saveAndFlush(CoreRevision(PmsRefs.deliverable(slot), RevisionNumber("v1", 1), 1, actor.userId, null))
                lifecycle.transition(rev.id, LifecycleState.IN_REVIEW, PmsRefs.scope(id), actor)
                lifecycle.transition(rev.id, LifecycleState.RELEASED, PmsRefs.scope(id), actor)
                fake.evidence[gate] = listOf(EvidenceItem(slot, "근거", rev.id, DeliverableStatus.APPROVED))
            }
            return
        }
        val slot = write("$path/deliverables", mapOf("gateId" to gate, "title" to "근거", "ownerId" to uid(engineer),
            "required" to true))["id"].asText()
        val url = "$path/deliverables/$slot/revisions"
        val rev = write(url, mapOf("fileName" to "file.pdf", "sizeBytes" to 5, "sha256" to "a".repeat(64)), login = engineer)["id"].asText()
        val requestId = write("$url/$rev/submit", line(), 200, login = engineer)["id"].asText()
        write("/approvals/$requestId/approve", emptyMap<String,String>(), 200, login = qa)
    }

    fun submit() {
        prepareEvidence()
        approval = write("$path/gates/$gate/submit", line(), 200)["id"].asText()
    }

    fun approve(v: Long = version) = call("POST", "/approvals/$approval/approve", qa, v)

    fun block(): Reply {
        val fake = quality as? FakeQualityRead
        if (fake == null) return call("POST", "$path/tickets", body = mapOf("kind" to "ISSUE", "title" to "차단",
            "ownerId" to uid(engineer), "gateId" to gate, "severity" to "HIGH", "blocking" to true, "dueDate" to "2027-02-01"))
        val actor = users.findActiveActor(pm)!!
        val ticket = UUID.randomUUID().toString()
        return try {
            tx.execute {
                access.lockForWrite(id, actor, version)
                fake.blockers[gate] = listOf(BlockerItem(ticket, "차단", gate))
                audit.record(actor.userId, PmsRefs.scope(id), PmsRefs.ticket(ticket), "TICKET_CREATED")
                val next = access.finishWrite(id)
                Reply(201, mapper.valueToTree(mapOf("projectVersion" to next, "result" to mapOf("id" to ticket))))
            }!!
        } catch (e: PlmException) {
            Reply(e.code.httpStatus, mapper.valueToTree(mapOf("code" to e.code.name)))
        }
    }

    fun race(a: () -> Reply, b: () -> Reply): List<Reply> {
        val barrier = CyclicBarrier(2)
        val pool = Executors.newFixedThreadPool(2)
        try {
            return listOf(a, b).map { op ->
                pool.submit(Callable { barrier.await(10, TimeUnit.SECONDS); op() })
            }.map { it.get(30, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
    }

    fun assertPending() {
        assertThat(get("/approvals/$approval")["status"].asText()).isEqualTo("PENDING")
        assertThat(get("$path/gates")["items"][0]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(baselines.count(PmsRefs.scope(id))).isZero()
        assertThat(events.events.filter { it.gateId == gate }).isEmpty()
    }

    fun gates(): List<JsonNode> = get("$path/gates")["items"].toList()

    /** 종료일은 출시 게이트의 예정일에 걸린다. PM이 그 예정일을 먼저 옮기면 종료일을 앞당길 수 있다. */
    fun moveGateThenShrink() {
        val launch = gates().last()
        assertThat(launch["dueDate"].asText()).isEqualTo("2027-12-31")
        val earlier = mapOf("endDate" to "2027-11-30")
        val blocked = call("PATCH", path, body = earlier).expect(409)
        assertThat(blocked["code"].asText()).isEqualTo("PERIOD_CONFLICT")
        assertThat(blocked["violations"].map { it["code"].asText() to it["entityId"] }).containsExactly("GATE_DUE_OUT_OF_RANGE" to launch["id"])

        val moved = write("$path/gates/${launch["id"].asText()}", mapOf("dueDate" to "2027-11-30"), 200, "PATCH")
        assertThat(moved["dueDate"].asText()).isEqualTo("2027-11-30")
        assertThat(write(path, earlier, 200, "PATCH")["endDate"].asText()).isEqualTo("2027-11-30")
        assertThat(gates().last()).isEqualTo(moved)
    }

    fun doubleApproval() {
        submit()
        val before = audit.list(PmsRefs.scope(id)).size
        val results = race({ approve() }, { approve() })
        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        assertThat(results.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
        val gates = get("$path/gates")
        assertThat(gates["projectVersion"].asLong()).isEqualTo(version + 1)
        assertThat(gates["items"][0]["status"].asText()).isEqualTo("PASSED")
        assertThat(gates["items"][1]["status"].asText()).isEqualTo("OPEN")
        assertThat(baselines.count(PmsRefs.scope(id))).isEqualTo(1)
        val snapshot = baselines.find(gates["items"][0]["baselineId"].asText())!!
        val revision = jdbc.queryForObject("select revision_id from pms_gate_evidence where request_id=?", String::class.java, approval)
        assertThat(snapshot.items.single().revisionId).isEqualTo(revision)
        assertThat(events.events.single { it.gateId == gate }.baselineId).isEqualTo(snapshot.id)
        assertThat(audit.list(PmsRefs.scope(id))).hasSize(before + 1)
    }

    /** 산출물 담당자는 게이트가 통과하기 전에는 뺄 수 없고, 통과한 뒤에는 역할 변경과 해제가 되며 기록은 그대로다. */
    fun releaseOwnerOfPassedGate() {
        val member = "$path/members/${uid(engineer)}"
        fun refused() = listOf(call("PUT", member, body = mapOf("role" to "VIEWER")), call("DELETE", member)).forEach {
            assertThat(it.expect(409)["code"].asText()).isEqualTo("REFERENCE_IN_USE")
        }
        prepareEvidence()
        refused()
        approval = write("$path/gates/$gate/submit", line(), 200)["id"].asText()
        refused()
        write("/approvals/$approval/approve", emptyMap<String, String>(), 200, login = qa)
        val baseline = get("$path/gates/$gate/baseline")["items"]
        val deliverable = get("$path/deliverables")["items"].single()
        assertThat(deliverable["ownerId"].asText()).isEqualTo(uid(engineer))

        assertThat(write(member, mapOf("role" to "VIEWER"), 200, "PUT")["role"].asText()).isEqualTo("VIEWER")
        assertThat(write(member, emptyMap<String, String>(), 200, "DELETE")["id"].asText()).isEqualTo(uid(engineer))

        call("GET", path, engineer, null).expect(403)
        assertThat(get("$path/deliverables")["items"].single()).isEqualTo(deliverable)
        assertThat(get("$path/gates/$gate/baseline")["items"]).isEqualTo(baseline)
        assertThat(get("$path/audit")["items"].map { it["action"].asText() }).contains("MEMBER_SAVED", "MEMBER_REMOVED")
    }

    fun inboxVsTicket() {
        for (offset in 0L..1L) {
            if (offset != 0L) newProject()
            submit()
            val resolved = CountDownLatch(1)
            val resume = CountDownLatch(1)
            val executor = Executors.newSingleThreadExecutor()
            probe.delegate = studio.plm.core.approval.ApprovalScopeProbe { request, scope ->
                check(request == approval && scope.id == id)
                resolved.countDown()
                check(resume.await(20, TimeUnit.SECONDS))
            }
            try {
                val future = executor.submit(Callable { approve(version + offset) })
                check(resolved.await(15, TimeUnit.SECONDS))
                val ticket = block().expect(201)
                assertThat(ticket["projectVersion"].asLong()).isEqualTo(version + 1)
                val mark = sql.mark()
                resume.countDown()
                val error = future.get(20, TimeUnit.SECONDS).expect(409)
                val first = sql.since(mark).firstStatementPerTransaction().single()
                assertThat(first.isForUpdate && first.touches("pms_project")).isTrue()
                assertThat(first.sql!!.lowercase()).doesNotContain(" join ", "core_user")
                if (offset == 0L) assertThat(error["code"].asText()).isEqualTo("STALE_VERSION")
                else {
                    assertThat(error["code"].asText()).isEqualTo("GATE_BLOCKED")
                    assertThat(error["violations"].any {
                        it["code"].asText() == "BLOCKING_TICKET_OPEN" && it["entityId"] == ticket["result"]["id"]
                    }).isTrue()
                }
                assertPending()
                assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version + 1)
            } finally {
                resume.countDown()
                probe.reset()
                executor.shutdownNow()
            }
        }
    }
}
