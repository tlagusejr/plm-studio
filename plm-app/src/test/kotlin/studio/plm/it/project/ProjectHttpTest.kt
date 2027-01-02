package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.app.demo.DemoSeedService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.fake.EnablePmsPortFakes
import java.util.UUID

@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnablePmsPortFakes
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class ProjectHttpTest : ProjectFixture() {
    @Autowired lateinit var seed: DemoSeedService

    @Test fun authorizationPrecedesStaleVersionThroughPort() {
        val actor = users.findActiveActor(viewer)!!
        val stale = version
        task()
        fun failure(authorize: () -> Unit) = assertThrows<PlmException> {
            tx.executeWithoutResult { access.lockForWriteAuthorized(id, actor, stale) { authorize() } }
        }.code
        assertThat(failure { throw PlmException.notFound() }).isEqualTo(ErrorCode.NOT_FOUND)
        assertThat(failure { throw PlmException.forbidden() }).isEqualTo(ErrorCode.FORBIDDEN)
        assertThat(failure {}).isEqualTo(ErrorCode.STALE_VERSION)
    }

    @Test fun twoStepApprovalRetriesRespectVersionAndTerminalState() {
        prepareEvidence()
        val director = viewer
        for (login in listOf(director, outsider)) {
            write("$path/members/${uid(login)}", mapOf("role" to "APPROVER"), 200, "PUT")
        }
        val approvers = mapOf("approverIds" to listOf(uid(qa), uid(director)))
        approval = write("$path/gates/$gate/submit", approvers, 200)["id"].asText()
        val url = "/approvals/$approval/approve"
        val initial = version
        call("POST", url, outsider).expect(403)
        call("POST", url, director).expect(403)
        val first = write(url, emptyMap<String, String>(), 200, login = qa)
        assertThat(first["currentSeq"].asInt()).isEqualTo(2)
        assertThat(first["status"].asText()).isEqualTo("PENDING")
        assertThat(approve(initial).expect(409)["code"].asText()).isEqualTo("STALE_VERSION")
        approve().expect(403)
        val last = write(url, emptyMap<String, String>(), 200, login = director)
        assertThat(last["status"].asText()).isEqualTo("APPROVED")
        assertThat(approve().expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION")
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version)
    }

    @Test fun pendingRequesterCanWithdrawBeforeRemoval() {
        prepareEvidence()
        val member = "$path/members/${uid(viewer)}"
        write(member, mapOf("role" to "PM"), 200, "PUT")
        approval = write("$path/gates/$gate/submit", line(), 200, login = viewer)["id"].asText()
        assertThat(call("DELETE", member).expect(409)["code"].asText()).isEqualTo("REFERENCE_IN_USE")
        val withdrawn = write("/approvals/$approval/withdraw", emptyMap<String, String>(), 200, login = viewer)
        assertThat(withdrawn["status"].asText()).isEqualTo("WITHDRAWN")
        assertThat(call("DELETE", member).expect(200)["result"]["id"].asText()).isEqualTo(uid(viewer))
    }

    @Test fun ineligibleApprover() {
        prepareEvidence()
        val staleLine = line()
        write("$path/members/${uid(qa)}", mapOf("role" to "VIEWER"), 200, "PUT")
        val before = get("$path/audit")
        val err = call("POST", "$path/gates/$gate/submit", body = staleLine).expect(400)
        assertThat(err["code"].asText()).isEqualTo("INVALID_INPUT")
        assertThat(err["violations"][0]["code"].asText()).isEqualTo("APPROVER_NOT_ELIGIBLE")
        assertThat(err["violations"][0]["field"].asText()).isEqualTo("approverIds")
        assertThat(get("$path/audit")).isEqualTo(before)
        assertThat(get("$path/gates")["items"][0]["status"].asText()).isEqualTo("OPEN")
        assertThat(jdbc.queryForObject("select count(*) from core_approval_request where subject_id=?", Int::class.java, gate)).isZero()
    }

    @Test fun childWritesIncrementOnce() {
        val capture = sql.capture {
            val parent = task()
            val child = task(parent = parent)
            val result = write("$path/tasks/$child", mapOf("progress" to 45.67), 200, "PATCH", engineer)
            assertThat(result["isLeaf"].asBoolean()).isTrue()
            assertThat(get("$path/wbs")["progress"].asDouble()).isEqualTo(45.67)
            assertThat(jdbc.queryForObject("select progress from pms_task where id=?", Int::class.java, parent)).isNull()
            write("$path/tasks/$child", mapOf("parentId" to null), 200, "PATCH")
            assertThat(get("$path/wbs")["progress"].asDouble()).isEqualTo(22.84)
        }
        val writes = capture.transactions().filter { tx -> tx.any { it.isUpdate && it.touches("pms_project") } }
        assertThat(writes).hasSize(4)
        writes.forEach { tx ->
            assertThat(tx.first().isForUpdate && tx.first().touches("pms_project")).isTrue()
            assertThat(tx.count { it.isUpdate && it.touches("pms_project") }).isEqualTo(1)
        }
    }

    @Test fun shrinkProject() {
        val task = task()
        val err = call("PATCH", path, body = mapOf("startDate" to "2027-02-01", "endDate" to "2027-06-30")).expect(409)
        assertThat(err["code"].asText()).isEqualTo("PERIOD_CONFLICT")
        assertThat(err["violations"].map { it["code"].asText() }).contains("TASK_OUT_OF_RANGE", "GATE_DUE_OUT_OF_RANGE")
        assertThat(err["violations"].map { it["entityId"].asText() }).contains(task)
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version)
    }

    @Test fun inboxRechecksLatestTicket() = inboxVsTicket()

    @Test fun simultaneousApproval() = doubleApproval()

    @Test fun fourGatesCompleteProject() {
        repeat(4) { index ->
            gate = get("$path/gates")["items"][index]["id"].asText()
            submit()
            val approved = approve().expect(200)
            assertThat(approved["projectVersion"].asLong()).isEqualTo(++version)
            assertThat(approved["result"]["projectVersion"].asLong()).isEqualTo(version)
        }
        val result = get(path)
        assertThat(result["status"].asText()).isEqualTo("COMPLETED")
        assertThat(result["currentStage"].isNull).isTrue()
        assertThat(baselines.count(PmsRefs.scope(id))).isEqualTo(4)
        call("PATCH", path, body = mapOf("name" to "변경")).expect(409)
    }

    @Test fun dependencyAndDeletion() {
        val a = task("선행")
        val b = task("후행")
        val input = mapOf("predecessorId" to a, "successorId" to b)
        val conflict = call("POST", "$path/dependencies", body = input).expect(409)
        assertThat(conflict["code"].asText()).isEqualTo("FS_CONFLICT")
        write("$path/tasks/$b", mapOf("startDate" to "2027-01-11", "endDate" to "2027-01-15"), 200, "PATCH")
        val edge = write("$path/dependencies", input)
        assertThat(edge["type"].asText()).isEqualTo("FS")
        call("DELETE", "$path/tasks/$a").expect(409)
        call("PATCH", "$path/tasks/$b", engineer, body = mapOf("progress" to 1)).expect(409)
        val edgeId = edge["id"].asText()
        write("$path/dependencies/$edgeId", emptyMap<String,String>(), 200, "DELETE")
        write("$path/tasks/$a", emptyMap<String,String>(), 200, "DELETE")
        assertThat(get("$path/wbs")["tasks"].size()).isEqualTo(1)
    }

    @Test fun siblingRace() {
        val a = task("A")
        val b = task("B")
        fun move(child: String, parent: String) = call("PATCH", "$path/tasks/$child", body = mapOf("parentId" to parent))
        val before = get("$path/audit")["items"].size()
        assertThat(race({ move(a, b) }, { move(b, a) }).map { it.status }).containsExactlyInAnyOrder(200, 409)
        val wbs = get("$path/wbs")
        assertThat(wbs["tasks"].count { it["parentId"].isNull }).isEqualTo(1)
        assertThat(wbs["projectVersion"].asLong()).isEqualTo(version + 1)
        assertThat(get("$path/audit")["items"].size()).isEqualTo(before + 1)
    }

    @Test fun approvalVsBlocker() {
        submit()
        val before = get("$path/audit")["items"].size()
        val (approval, ticket) = race({ approve() }, { block() })
        assertThat(listOf(approval, ticket).count { it.status == 409 }).isEqualTo(1)
        if (ticket.status == 201) {
            assertPending()
            val err = approve(version + 1).expect(409)
            assertThat(err["code"].asText()).isEqualTo("GATE_BLOCKED")
            assertThat(err["violations"][0]["entityId"]).isEqualTo(ticket.json["result"]["id"])
        } else {
            approval.expect(200)
            assertThat(baselines.count(PmsRefs.scope(id))).isEqualTo(1)
            assertThat(events.events.count { it.gateId == gate }).isEqualTo(1)
        }
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version + 1)
        assertThat(get("$path/audit")["items"].size()).isEqualTo(before + 1)
    }

    @Test fun participantFailure() {
        submit()
        val before = get("$path/audit")
        events.failGate = gate
        try {
            approve().expect(500)
            assertPending()
            assertThat(get("$path/audit")).isEqualTo(before)
        } finally {
            events.failGate = null
        }
    }

    @Test fun membershipReferences() {
        task()
        submit()
        listOf(pm, engineer, qa).forEach {
            val err = call("DELETE", "$path/members/${uid(it)}").expect(409)
            assertThat(err["code"].asText()).isEqualTo("REFERENCE_IN_USE")
        }
        assertThat(call("DELETE", "$path/members/${uid(viewer)}").expect(200)["result"]["id"].asText()).isEqualTo(uid(viewer))
        call("GET", path, viewer).expect(403)
    }

    @Test fun ownerOnlyCancel() {
        write("$path/members/${uid(viewer)}", mapOf("role" to "PM"), 200, "PUT")
        val reason = mapOf("reason" to "종료")
        call("POST", "$path/cancel", viewer, body = reason).expect(403)
        submit()
        assertThat(call("POST", "$path/cancel", body = reason).expect(409)["code"].asText()).isEqualTo("APPROVAL_PENDING")
        write("/approvals/$approval/withdraw", emptyMap<String, String>(), 200)
        assertThat(write("$path/cancel", reason, 200)["status"].asText()).isEqualTo("CANCELLED")
        call("PATCH", path, body = mapOf("name" to "변경")).expect(409)
    }

    @Test fun auditKeepsChangedValues() {
        fun last(action: String) = get("$path/audit")["items"].single { it["action"].asText() == action }
            .let { it["beforeState"].asText() to it["afterState"].asText() }

        val name = get(path)["name"].asText()
        write(path, mapOf("name" to "바뀐 이름", "endDate" to "2028-01-31"), 200, "PATCH")
        val (oldProject, newProject) = last("PROJECT_UPDATED")
        assertThat(oldProject).startsWith("name=$name,").doesNotContain("endDate=2028-01-31")
        assertThat(newProject).startsWith("name=바뀐 이름,").endsWith("endDate=2028-01-31")

        val task = task("작업")
        write("$path/tasks/$task", mapOf("progress" to 45.5, "assigneeId" to null), 200, "PATCH")
        val (oldTask, newTask) = last("TASK_UPDATED")
        assertThat(oldTask).contains("title=작업,", "assignee=${uid(engineer)}").endsWith("progress=0")
        assertThat(newTask).contains("title=작업,", "assignee=-").endsWith("progress=45.5")

        write("$path/cancel", mapOf("reason" to " 사업 종료 "), 200)
        assertThat(last("PROJECT_CANCELLED")).isEqualTo("ACTIVE" to "CANCELLED: 사업 종료")
    }

    @Test fun auditNamesCreatedAndDeletedTasksAndLinks() {
        // 테스트 시계가 멈춰 있어 시각으로는 순서를 알 수 없다. 앞에서 본 기록을 빼고 고른다.
        val seen = mutableSetOf<String>()
        fun last(action: String) = get("$path/audit")["items"].single { it["action"].asText() == action && it["id"].asText() !in seen }
            .also { seen += it["id"].asText() }
            .let { it["beforeState"].textValue() to it["afterState"].textValue() }
        val assignee = uid(engineer)
        val a = task("선행")
        val created = "title=선행,parent=-,sortNo=1,assignee=$assignee,startDate=2027-01-01,endDate=2027-01-10,weight=1,progress=0"
        assertThat(last("TASK_CREATED")).isEqualTo(null to created)

        val long = "후".repeat(200)
        val b = write("$path/tasks", mapOf("title" to long, "sortNo" to 2, "startDate" to "2027-01-11", "endDate" to "2027-01-15"))["id"].asText()
        val edge = write("$path/dependencies", mapOf("predecessorId" to a, "successorId" to b))["id"].asText()
        val link = "predecessor=(id=$a,title=선행,startDate=2027-01-01,endDate=2027-01-10,assignee=$assignee)," +
            "successor=(id=$b,title=$long,startDate=2027-01-11,endDate=2027-01-15,assignee=-)"
        assertThat(last("DEPENDENCY_CREATED")).isEqualTo(null to link)
        write("$path/dependencies/$edge", emptyMap<String, String>(), 200, "DELETE")
        assertThat(last("DEPENDENCY_DELETED")).isEqualTo(link to null)

        write("$path/tasks/$a", emptyMap<String, String>(), 200, "DELETE")
        assertThat(last("TASK_DELETED")).isEqualTo(created to null)

        // 제목이 둘 다 가장 길어도 잘리지 않는다.
        val c = write("$path/tasks", mapOf("title" to long, "sortNo" to 3, "assigneeId" to assignee, "startDate" to "2027-01-16", "endDate" to "2027-01-20"))["id"].asText()
        write("$path/dependencies", mapOf("predecessorId" to b, "successorId" to c))
        assertThat(last("DEPENDENCY_CREATED").second).endsWith("endDate=2027-01-20,assignee=$assignee)")
    }

    @Test fun ownerAndMemberErrorsIdentifyTheirOwnInputFields() {
        val ownerError = call("PUT", "$path/owner", body = mapOf("ownerId" to uid(outsider))).expect(400)
        val memberError = call("PUT", "$path/members/${UUID.randomUUID()}", body = mapOf("role" to "PM")).expect(400)
        for ((error, field) in listOf(ownerError to "ownerId", memberError to "userId")) {
            assertThat(error["code"].asText()).isEqualTo("INVALID_INPUT")
            assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() })
                .containsExactly("REFERENCE_NOT_FOUND" to field)
        }
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version)
    }

    @Test fun changeOwner() {
        val owner = mapOf("ownerId" to uid(viewer))
        assertThat(call("PUT", "$path/owner", body = owner).expect(400)["violations"][0]["code"].asText()).isEqualTo("OWNER_ROLE_FIXED")
        call("PUT", "$path/owner", body = mapOf("ownerId" to uid(outsider))).expect(400)
        write("$path/members/${uid(viewer)}", mapOf("role" to "PM"), 200, "PUT")
        call("PUT", "$path/owner", engineer, body = owner).expect(403)
        call("PUT", "$path/owner", body = mapOf("ownerId" to uid(pm))).expect(400)

        // 소유자가 아닌 PM도 넘길 수 있고 누가 누구에게 넘겼는지 남는다.
        assertThat(write("$path/owner", owner, 200, "PUT", viewer)["ownerId"].asText()).isEqualTo(uid(viewer))
        val record = get("$path/audit")["items"].single { it["action"].asText() == "PROJECT_OWNER_CHANGED" }
        assertThat(record["actorId"].asText()).isEqualTo(uid(viewer))
        assertThat(record["beforeState"].asText()).startsWith("owner=").endsWith("(${uid(pm)})")
        assertThat(record["afterState"].asText()).startsWith("owner=사용자(${uid(viewer)})")

        // 이전 소유자는 PM으로 남고, 이제 멤버에서 뺄 수 있다.
        write("$path/members/${uid(pm)}", emptyMap<String, String>(), 200, "DELETE", viewer)
    }

    /** 소유자가 PM이 아닐 수 없으므로 PMS에는 소유자 변경 규칙을 두지 않는다. 그 근거를 고정한다. */
    @Test fun ownerAlwaysStaysPm() {
        fun refused(reply: Reply) =
            assertThat(reply.expect(409)["violations"].map { it["code"].asText() }).containsExactly("OWNER_ROLE_FIXED")
        val owner = "$path/members/${uid(pm)}"
        write("$path/members/${uid(viewer)}", mapOf("role" to "PM"), 200, "PUT")
        listOf(pm, viewer).forEach { actor ->
            listOf("MEMBER", "APPROVER", "VIEWER").forEach { refused(call("PUT", owner, actor, body = mapOf("role" to it))) }
            refused(call("DELETE", owner, actor))
        }
        assertThat(get("$path/members")["items"].single { it["userId"].asText() == uid(pm) }["role"].asText()).isEqualTo("PM")

        val input = mapOf(
            "code" to "npd-" + UUID.randomUUID().toString().take(10), "name" to "신규", "startDate" to "2027-01-01",
            "endDate" to "2027-12-31", "members" to listOf(mapOf("userId" to uid(pm), "role" to "MEMBER")),
        )
        val error = call("POST", "/projects", pm, null, input).expect(400)
        assertThat(error["violations"].map { it["code"].asText() }).containsExactly("OWNER_ROLE_FIXED")
    }

    @Test fun takingOwnershipDoesNotAllowCancel() {
        val reason = mapOf("reason" to "종료")
        fun owner(login: String) = mapOf("ownerId" to uid(login))
        fun cancelOwner() = get(path)["cancelOwnerId"].let { if (it.isNull) null else it.asText() }
        listOf(viewer, engineer).forEach { write("$path/members/${uid(it)}", mapOf("role" to "PM"), 200, "PUT") }
        assertThat(cancelOwner()).isNull()

        // 다른 PM이 소유자를 가져가거나 또 다른 PM을 거쳐도 취소 권한은 원래 소유자에게 남는다.
        write("$path/owner", owner(viewer), 200, "PUT", viewer)
        assertThat(cancelOwner()).isEqualTo(uid(pm))
        call("POST", "$path/cancel", viewer, body = reason).expect(403)
        write("$path/owner", owner(engineer), 200, "PUT", viewer)
        call("POST", "$path/cancel", engineer, body = reason).expect(403)
        call("POST", "$path/cancel", viewer, body = reason).expect(403)
        call("PUT", "$path/owner", engineer, body = owner(engineer)).expect(400)
        val record = get("$path/audit")["items"].filter { it["action"].asText() == "PROJECT_OWNER_CHANGED" }
        assertThat(record).hasSize(2).allSatisfy { assertThat(it["afterState"].asText()).contains(",cancelOwner=").endsWith("(${uid(pm)})") }

        // 원래 소유자를 멤버에서 빼도 권한이 넘어오지 않는다.
        write("$path/members/${uid(pm)}", emptyMap<String, String>(), 200, "DELETE", engineer)
        call("POST", "$path/cancel", engineer, body = reason).expect(403)
        write("$path/members/${uid(pm)}", mapOf("role" to "PM"), 200, "PUT", engineer)

        // 원래 소유자가 직접 넘기면 현재 소유자가 취소할 수 있고 원래 소유자는 못 한다.
        write("$path/owner", owner(engineer), 200, "PUT")
        assertThat(cancelOwner()).isNull()
        call("POST", "$path/cancel", body = reason).expect(403)
        write("$path/cancel", reason, 200, login = engineer)
        call("PUT", "$path/owner", engineer, body = owner(viewer)).expect(409)
    }

    @Test fun originalOwnerCanStillCancelAfterTakeover() {
        write("$path/members/${uid(viewer)}", mapOf("role" to "PM"), 200, "PUT")
        write("$path/owner", mapOf("ownerId" to uid(viewer)), 200, "PUT", viewer)
        assertThat(write("$path/cancel", mapOf("reason" to "종료"), 200)["status"].asText()).isEqualTo("CANCELLED")
    }

    @Test fun currentOwnerCancelsWhenOriginalOwnerIsInactive() {
        write("$path/members/${uid(viewer)}", mapOf("role" to "PM"), 200, "PUT")
        write("$path/owner", mapOf("ownerId" to uid(viewer)), 200, "PUT", viewer)
        call("POST", "$path/cancel", viewer, body = mapOf("reason" to "종료")).expect(403)
        jdbc.update("update core_user set active = false where id = ?", uid(pm))
        assertThat(get(path, viewer)["cancelOwnerId"].isNull).isTrue()
        write("$path/cancel", mapOf("reason" to "종료"), 200, login = viewer)
    }

    @Test fun accessAndOwnership() {
        call("GET", path, null).expect(401)
        call("GET", path, outsider).expect(403)
        call("PATCH", path, viewer, body = mapOf("name" to "변경")).expect(403)
        call("GET", "/projects/${UUID.randomUUID()}").expect(404)
        val foreign = gate
        newProject()
        call("GET", "$path/gates/$foreign/check").expect(404)
        assertThat(get("/projects", outsider)["items"].size()).isZero()
    }

    @Test fun demoSeedIsIdempotent() {
        seed.seedAll()
        val dashboard = get("/dashboard", "pm")
        seed.seedAll()
        assertThat(get("/dashboard", "pm")).isEqualTo(dashboard)
        val main = dashboard["projects"].single { it["code"].asText() == "NPD-001" }
        assertThat(main["progress"].asDouble()).isEqualTo(25.0)
        val url = "/projects/" + main["id"].asText()
        assertThat(get("$url/members", "pm")["items"].size()).isEqualTo(5)
        assertThat(get("$url/wbs", "pm")["dependencies"].size()).isEqualTo(1)
    }
}
