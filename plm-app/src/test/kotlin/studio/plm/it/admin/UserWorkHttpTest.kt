package studio.plm.it.admin

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.core.testkit.UserDeactivator
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import java.util.UUID

/** 남은 일의 묶음마다 세는 것과 세지 않는 것을 실제 API로 만든 자료에서 확인한다. */
@PdmIntegrationTest
class UserWorkHttpTest(
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val deactivator: UserDeactivator,
) : PdmFixture() {
    private lateinit var admin: String
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        admin = login(SystemRole.ADMIN)
        scope = newScope()
    }

    /** 한 PM과 멤버를 가진 진행 중 프로젝트. [version]은 마지막 projectVersion이다. */
    private inner class Project(val pm: String = login(), val member: String = login(), val qa: String = login(), val qa2: String = login()) {
        val code = "W-${short()}".uppercase()
        val id: String
        var version: Long
        val gates: List<String>

        init {
            val created = call("POST", "/projects", pm, null, mapOf(
                "code" to code, "name" to "프로젝트 $code", "startDate" to "2027-01-01", "endDate" to "2027-12-31",
                "members" to listOf(member to "MEMBER", qa to "APPROVER", qa2 to "APPROVER").map { mapOf("userId" to uid(it.first), "role" to it.second) },
            )).expect(201)
            id = created["id"].asText()
            version = created["projectVersion"].asLong()
            gates = call("GET", "/projects/$id/gates", pm).expect(200)["items"].map { it["id"].asText() }
        }

        fun send(method: String, suffix: String, body: Any, status: Int, login: String = pm): JsonNode {
            val json = call(method, if (suffix.startsWith("/approvals")) suffix else "/projects/$id$suffix", login, version, body).expect(status)
            version = json["projectVersion"].asLong()
            return json["result"]
        }

        fun task(title: String, parent: String? = null, progress: Int = 0, assignee: String = member) = send("POST", "/tasks", mapOf(
            "title" to title, "sortNo" to 1, "parentId" to parent, "assigneeId" to uid(assignee), "progress" to progress,
            "startDate" to "2027-01-01", "endDate" to "2027-01-10",
        ), 201)["id"].asText()

        fun deliverable(title: String) =
            send("POST", "/deliverables", mapOf("gateId" to gates[0], "title" to title, "ownerId" to uid(member), "required" to true), 201)["id"].asText()

        fun ticket(title: String) = send("POST", "/tickets", mapOf(
            "kind" to "ISSUE", "title" to title, "ownerId" to uid(member), "severity" to "LOW", "blocking" to false,
        ), 201)["id"].asText()

        fun status(status: String) = jdbc.update("update pms_project set status = ? where id = ?", status, id)
    }

    // PMS

    @Test
    fun `유일한 PM과 소유자를 세고 다른 PM이 활성이거나 프로젝트가 끝나면 뺀다`() {
        val project = Project()
        val second = login()
        assertThat(totals(project.pm)).isEqualTo(mapOf("SOLE_MANAGER PMS/PROJECT" to 1L, "OWNERSHIP PMS/PROJECT" to 1L))
        group(project.pm, "SOLE_MANAGER PMS/PROJECT").let {
            val sample = it["samples"].single()
            assertThat(sample["subjectRef"]).isEqualTo(ref("PMS", "PROJECT", project.id))
            assertThat(sample["scopeRef"]).isEqualTo(mapper.valueToTree(mapOf("module" to "PMS", "id" to project.id)))
            assertThat(sample["title"].asText() to sample["context"].asText()).isEqualTo("프로젝트 ${project.code}" to project.code)
        }

        project.send("PUT", "/members/${uid(second)}", mapOf("role" to "PM"), 200)
        assertThat(totals(project.pm)).isEqualTo(mapOf("OWNERSHIP PMS/PROJECT" to 1L))
        assertThat(totals(second)).isEmpty()

        val pmId = uid(project.pm)
        deactivator.deactivate(pmId)
        assertThat(totals(second)).describedAs("다른 PM이 비활성").isEqualTo(mapOf("SOLE_MANAGER PMS/PROJECT" to 1L))
        assertThat(totalsById(pmId)).describedAs("비활성 사용자의 남은 일도 볼 수 있다").isEqualTo(mapOf("OWNERSHIP PMS/PROJECT" to 1L))

        listOf("COMPLETED", "CANCELLED").forEach {
            project.status(it)
            assertThat(totals(second)).isEmpty()
            assertThat(totalsById(pmId)).isEmpty()
        }
    }

    @Test
    fun `끝나지 않은 담당 작업만 센다`() {
        val project = Project()
        val parent = project.task("상위")
        project.task("진행", parent, 99)
        project.task("완료", parent, 100)
        project.task("남의 작업", assignee = project.pm)
        assertThat(totals(project.member)).isEqualTo(mapOf("ASSIGNMENT PMS/TASK" to 1L))
        assertThat(titles(project.member, "ASSIGNMENT PMS/TASK")).containsExactly("진행")
        project.status("COMPLETED")
        assertThat(totals(project.member)).isEmpty()
    }

    @Test
    fun `통과한 게이트의 산출물과 해결된 티켓은 세지 않는다`() {
        val project = Project()
        project.deliverable("통과할 산출물")
        // 산출물은 열린 게이트에만 등록할 수 있다. 다음 게이트로 넘어간 상태를 만든다.
        jdbc.update("update pms_deliverable set gate_id = ? where id = ?", project.gates[1], project.deliverable("남은 산출물"))
        val moving = project.ticket("진행 중")
        val done = project.ticket("해결됨")
        project.ticket("열림")
        project.send("PATCH", "/tickets/$moving", mapOf("status" to "IN_PROGRESS"), 200)
        project.send("PATCH", "/tickets/$done", mapOf("status" to "RESOLVED"), 200)
        assertThat(totals(project.member)).isEqualTo(mapOf("OWNERSHIP PMS/DELIVERABLE" to 2L, "OWNERSHIP PMS/TICKET" to 2L))

        val baseline = UUID.randomUUID().toString()
        jdbc.update("insert into core_baseline values (?, 'PMS', ?, 'G1', ?, current_timestamp)", baseline, project.id, uid(project.pm))
        jdbc.update("update pms_gate set status = 'PASSED', baseline_id = ? where id = ?", baseline, project.gates[0])
        project.send("PATCH", "/tickets/$done", mapOf("status" to "CLOSED"), 200)
        assertThat(titles(project.member, "OWNERSHIP PMS/DELIVERABLE")).containsExactly("남은 산출물")
        assertThat(titles(project.member, "OWNERSHIP PMS/TICKET")).containsExactly("열림", "진행 중")

        project.status("CANCELLED")
        assertThat(totals(project.member)).isEmpty()
    }

    // 결재

    @Test
    fun `결재는 차례가 아닌 단계도 세고 결정하거나 회수하면 빠진다`() {
        val project = Project()
        val id = project.deliverable("요구사항서")
        val revision = project.send("POST", "/deliverables/$id/revisions", mapOf("fileName" to "a.pdf", "sizeBytes" to 1, "sha256" to "a".repeat(64)), 201, project.member)["id"].asText()
        val approval = project.send("POST", "/deliverables/$id/revisions/$revision/submit", mapOf("approverIds" to listOf(uid(project.qa), uid(project.qa2))), 200, project.member)["id"].asText()

        val decision = mapOf("DECISION CORE/APPROVAL" to 1L)
        val submitted = mapOf("SUBMISSION CORE/APPROVAL" to 1L, "OWNERSHIP PMS/DELIVERABLE" to 1L)
        assertThat(totals(project.qa)).isEqualTo(decision)
        assertThat(totals(project.qa2)).describedAs("아직 차례가 아님").isEqualTo(decision)
        assertThat(totals(project.member)).isEqualTo(submitted)
        for ((login, key) in listOf(project.qa2 to "DECISION CORE/APPROVAL", project.member to "SUBMISSION CORE/APPROVAL")) {
            val sample = group(login, key)["samples"].single()
            assertThat(sample["subjectRef"]).isEqualTo(ref("CORE", "APPROVAL", approval))
            assertThat(sample["scopeRef"]).isEqualTo(mapper.valueToTree(mapOf("module" to "PMS", "id" to project.id)))
            assertThat(sample["title"].asText()).contains("요구사항서")
            assertThat(sample["context"].isNull).isTrue()
        }

        project.send("POST", "/approvals/$approval/approve", emptyMap<String, Any>(), 200, project.qa)
        assertThat(totals(project.qa)).isEmpty()
        assertThat(totals(project.qa2)).isEqualTo(decision)
        project.send("POST", "/approvals/$approval/withdraw", emptyMap<String, Any>(), 200, project.member)
        assertThat(totals(project.qa2)).isEmpty()
        assertThat(totals(project.member)).isEqualTo(submitted - "SUBMISSION CORE/APPROVAL")
    }

    // PDM

    @Test
    fun `유일한 MANAGER와 범위 소유자를 세고 다른 MANAGER가 활성이면 뺀다`() {
        val both = mapOf("SOLE_MANAGER PDM/SCOPE" to 1L, "OWNERSHIP PDM/SCOPE" to 1L)
        assertThat(totals(scope.manager)).isEqualTo(both)
        write(scope, "PUT", "/members/${uid(scope.editor2)}", mapOf("role" to "MANAGER"), scope.manager)
        assertThat(totals(scope.manager)).isEqualTo(both - "SOLE_MANAGER PDM/SCOPE")
        assertThat(totals(scope.editor2)).isEmpty()
        deactivator.deactivate(uid(scope.editor2))
        assertThat(totals(scope.manager)).isEqualTo(both)
        assertThat(totals(scope.editor)).isEmpty()
    }

    @Test
    fun `품목, BOM, 문서는 최신 개정이 발행되면 빠지고 새 개정을 만들면 다시 센다`() {
        val part = part("P-1", scope.editor)
        val bom = write(scope, "POST", "/boms", mapOf("rootPartId" to part.id, "rootPartRevisionId" to part.revisionId), scope.editor, 201)
        val document = document("D-1")
        val all = mapOf("OWNERSHIP PDM/PART" to 1L, "OWNERSHIP PDM/BOM" to 1L, "OWNERSHIP PDM/DOCUMENT" to 1L)
        assertThat(totals(scope.editor)).isEqualTo(all)
        assertThat(titles(scope.editor, "OWNERSHIP PDM/PART")).containsExactly("P-1 품목 P-1")
        assertThat(titles(scope.editor, "OWNERSHIP PDM/BOM")).containsExactly("P-1 EBOM")
        assertThat(titles(scope.editor, "OWNERSHIP PDM/DOCUMENT")).containsExactly("D-1 문서 D-1")
        assertThat(group(scope.editor, "OWNERSHIP PDM/PART")["samples"].single()["context"].asText()).isEqualTo(scopeCode())

        val approval = submitEco("ECO-1", item("PART", part.id, part.revisionId), item("DOCUMENT", document["id"].asText(), document["latestRevisionId"].asText()))
        val reviewing = all + mapOf("OWNERSHIP PDM/ECO" to 1L, "SUBMISSION CORE/APPROVAL" to 1L)
        assertThat(totals(scope.editor)).describedAs("결재 중인 ECO는 상신과 소유 항목에 모두 나온다").isEqualTo(reviewing)
        assertThat(group(scope.approver, "DECISION CORE/APPROVAL")["samples"].single()["scopeRef"])
            .isEqualTo(mapper.valueToTree(mapOf("module" to "PDM", "id" to scope.id)))
        approve(approval)
        assertThat(totals(scope.editor)).isEqualTo(mapOf("OWNERSHIP PDM/BOM" to 1L))

        approve(submitEco("ECO-2", item("BOM", bom.id, bom.revisionId)))
        assertThat(totals(scope.editor)).isEmpty()
        val ebom = get(scope, "/boms/${bom.id}")["item"]
        write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)
        assertThat(titles(scope.editor, "OWNERSHIP PDM/BOM")).containsExactly("P-1 MBOM")

        write(scope, "POST", "/parts/${part.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        assertThat(totals(scope.editor)).isEqualTo(mapOf("OWNERSHIP PDM/PART" to 1L, "OWNERSHIP PDM/BOM" to 1L))
    }

    @Test
    fun `체크아웃은 문서 소유자가 아니라 체크아웃한 사람에게 센다`() {
        val id = document("D-CO")["id"].asText()
        write(scope, "POST", "/documents/$id/checkout", null, scope.editor2)
        assertThat(totals(scope.editor2)).isEqualTo(mapOf("CHECKOUT PDM/DOCUMENT" to 1L))
        assertThat(totals(scope.editor)).isEqualTo(mapOf("OWNERSHIP PDM/DOCUMENT" to 1L))
        val sample = group(scope.editor2, "CHECKOUT PDM/DOCUMENT")["samples"].single()
        assertThat(sample["subjectRef"]).isEqualTo(ref("PDM", "DOCUMENT", id))
        write(scope, "POST", "/documents/$id/cancel-checkout", null, scope.editor2)
        assertThat(totals(scope.editor2)).isEmpty()
    }

    @Test
    fun `ECO와 ECR은 묶음을 나누고 승인된 ECR은 세지 않는다`() {
        val part = part("P-R", scope.editor2)
        approve(submitEco("ECO-R", item("PART", part.id, part.revisionId), login = scope.editor2))
        write(scope, "POST", "/ecos", mapOf("number" to "ECO-D", "title" to "초안"), scope.editor, 201)
        val ecr = write(scope, "POST", "/ecrs", mapOf("number" to "ECR-D", "title" to "요청", "reason" to "사유"), scope.editor, 201).id
        val both = mapOf("OWNERSHIP PDM/ECO" to 1L, "OWNERSHIP PDM/ECR" to 1L)
        assertThat(totals(scope.editor)).isEqualTo(both)
        assertThat(titles(scope.editor, "OWNERSHIP PDM/ECR")).containsExactly("ECR-D 요청")

        write(scope, "PUT", "/ecrs/$ecr", mapOf("title" to "요청", "reason" to "사유", "items" to listOf(mapOf("entityType" to "PART", "entityId" to part.id, "revisionId" to part.revisionId))))
        val approval = write(scope, "POST", "/ecrs/$ecr/submit", approvers())["lastApprovalId"].asText()
        assertThat(totals(scope.editor)).isEqualTo(both + ("SUBMISSION CORE/APPROVAL" to 1L))
        approve(approval)
        assertThat(totals(scope.editor)).isEqualTo(both - "OWNERSHIP PDM/ECR")
    }

    // 개수와 SQL 수

    @Test
    fun `여섯 건이면 total은 6이고 samples는 번호 순 5건이다`() {
        listOf(4, 2, 6, 1, 5, 3).forEach { part("P-$it", scope.editor) }
        val group = group(scope.editor, "OWNERSHIP PDM/PART")
        assertThat(group["total"].asLong()).isEqualTo(6)
        assertThat(group["samples"].map { it["title"].asText() }).isEqualTo((1..5).map { "P-$it 품목 P-$it" })
    }

    @Test
    fun `품목과 문서가 많아져도 SQL 수가 같다`() {
        part("P-0", scope.editor)
        document("D-0")
        val id = uid(scope.editor)
        fun statements() = sql.capture { call("GET", "/admin/users/$id/work", admin).expect(200) }.statements
        val few = statements()
        assertThat(totals(scope.editor)).isEqualTo(mapOf("OWNERSHIP PDM/PART" to 1L, "OWNERSHIP PDM/DOCUMENT" to 1L))

        (1..40).forEach { part("P-$it", scope.editor); document("D-$it") }
        val many = statements()
        assertThat(totals(scope.editor)).isEqualTo(mapOf("OWNERSHIP PDM/PART" to 41L, "OWNERSHIP PDM/DOCUMENT" to 41L))
        assertThat(many.map { it.sql }).isEqualTo(few.map { it.sql })
        assertThat(many).allMatch { it.isSelect && !it.isForUpdate }
        val lists = many.filter { it.touches("pdm_part") || it.touches("pdm_document") }.filterNot { it.sql!!.contains("count(") }
        assertThat(lists).describedAs("목록은 개수를 제한해 읽는다").isNotEmpty().allMatch { it.sql!!.contains(Regex("fetch first|limit")) }
    }

    @Test
    fun `남은 일이 있어도 비활성화되고 남은 일은 그대로다`() {
        part("P-KEEP", scope.editor)
        val id = uid(scope.editor)
        val before = totalsById(id)
        assertThat(before).isNotEmpty()
        call("PUT", "/admin/users/$id/active", admin, 0, mapOf("active" to false)).expect(200)
        assertThat(totalsById(id)).isEqualTo(before)
    }

    // 도구

    private val JsonNode.id: String get() = this["id"].asText()
    private val JsonNode.revisionId: String get() = this["revision"]["revisionId"].asText()

    private fun short() = UUID.randomUUID().toString().take(8)

    private fun ref(module: String, type: String, id: String): JsonNode =
        mapper.valueToTree(mapOf("module" to module, "entityType" to type, "entityId" to id, "revisionId" to null))

    private fun scopeCode() = get(scope)["code"].asText()

    private fun part(number: String, owner: String): JsonNode =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to "품목 $number", "unit" to "EA"), owner, 201)

    private fun document(number: String): JsonNode =
        write(scope, "POST", "/documents", mapOf("number" to number, "title" to "문서 $number"), scope.editor, 201)

    private fun item(type: String, id: String, revisionId: String) = mapOf("entityType" to type, "entityId" to id, "toRevisionId" to revisionId)

    private fun approvers() = mapOf("approverIds" to listOf(uid(scope.approver)))

    private fun submitEco(number: String, vararg items: Map<String, Any?>, login: String = scope.editor): String {
        val id = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "변경"), login, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items.toList()), login)
        return write(scope, "POST", "/ecos/$id/submit", approvers(), login)["lastApprovalId"].asText()
    }

    private fun approve(approvalId: String) {
        val decided = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }

    /** "kind module/entityType" → 묶음. */
    private fun groupsById(id: String): Map<String, JsonNode> {
        val body = call("GET", "/admin/users/$id/work", admin).expect(200)
        assertThat(body["userId"].asText()).isEqualTo(id)
        return body["groups"].associateBy { "${it["kind"].asText()} ${it["module"].asText()}/${it["entityType"].asText()}" }
    }

    private fun totalsById(id: String) = groupsById(id).mapValues { it.value["total"].asLong() }

    private fun totals(login: String) = totalsById(uid(login))

    private fun group(login: String, key: String): JsonNode = groupsById(uid(login)).getValue(key)

    private fun titles(login: String, key: String) = group(login, key)["samples"].map { it["title"].asText() }
}
