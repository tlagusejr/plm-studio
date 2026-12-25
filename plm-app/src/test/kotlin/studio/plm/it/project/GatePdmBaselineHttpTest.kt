package studio.plm.it.project

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.core.annotation.Order
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.event.TransactionPhase
import org.springframework.transaction.event.TransactionalEventListener
import studio.plm.PlmStudioApplication
import studio.plm.core.gate.GatePassContext
import studio.plm.core.gate.GatePassParticipant
import studio.plm.core.gate.GatePassedEvent
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.SystemRole
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.fake.EnableApprovalScopeProbe

/** 켜면 PDM 대상을 한 번 더 넣어 core의 기준선 검사가 그 대상을 가리키며 실패하게 한다. */
@Order(2)
class DuplicateTargetParticipant : GatePassParticipant {
    var on = false

    override fun participate(context: GatePassContext): GatePassContext =
        if (on) context.withAdditionalRevisionRefs(context.targets.map { it.ref }) else context
}

/** `BaselineGatePassParticipant`가 기준선과 항목을 저장하고 결재·감사까지 기록한 뒤 커밋 직전에 실패를 주입한다. */
class PostBaselineFailureHook {
    var failGate: String? = null
    var seenBaselineId: String? = null

    @TransactionalEventListener(phase = TransactionPhase.BEFORE_COMMIT)
    fun beforeCommit(event: GatePassedEvent) {
        if (event.gateId == failGate) {
            seenBaselineId = event.baselineId
            error("기준선 저장 이후 단계 실패")
        }
    }
}

/** PDM 대상이 있는 게이트의 최종 승인과 기준선. 품목·BOM은 실제 ECO로 발행한다. */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class, DuplicateTargetParticipant::class, PostBaselineFailureHook::class)
class GatePdmBaselineHttpTest : GatePdmTargetFixture() {
    @Autowired lateinit var duplicate: DuplicateTargetParticipant
    @Autowired lateinit var postBaselineFailure: PostBaselineFailureHook
    private val url get() = "$path/gates/$gate/baseline"

    @AfterEach
    fun reset() {
        duplicate.on = false
        events.failGate = null
        postBaselineFailure.failGate = null
        postBaselineFailure.seenBaselineId = null
    }

    private fun JsonNode.codes() = this["violations"].map { it["code"].asText() }

    private fun JsonNode.pinned() = this["items"].map { Item(it["ref"]["entityType"].asText(), it["ref"]["entityId"].asText(), it["ref"]["revisionId"].asText()) }

    private fun pass() {
        approve().expect(200)
        version++
    }

    private fun releasedBom(): Item {
        val child = pdm.part()
        val root = pdm.part()
        return pdm.bom(root, child).also { pdm.release(child, root, it) }
    }

    /** 최종 승인이 막히고 결재·기준선·감사·버전이 그대로인지 확인한다. */
    private fun blocked(login: String = qa, status: Int = 409): JsonNode {
        val pdmVersion = pdm.version
        val reply = unchanged { call("POST", "/approvals/$approval/approve", login).expect(status) }
        assertPending()
        assertThat(pdm.version).isEqualTo(pdmVersion)
        return reply
    }

    private fun assertRestricted(reply: JsonNode, vararg items: Item) {
        assertThat(reply["code"].asText()).isEqualTo("GATE_BLOCKED")
        assertThat(reply.codes()).containsExactly("HOOK_VIOLATION")
        assertThat(reply["violations"].single().fieldNames().asSequence().toSet()).containsExactlyInAnyOrder("code", "message")
        items.forEach { assertThat(reply.toString()).doesNotContain(it.id, it.revisionId) }
        assertThat(reply.toString()).doesNotContain(pdm.id, "\"PART\"", "\"BOM\"", "pdmTargets")
    }

    @Test
    fun `PDM을 볼 수 없는 결재자가 승인해도 지정한 대상이 모두 산출물과 한 기준선에 담긴다`() {
        val other = newPdmScope()
        other.member(pm, "VIEWER")
        val bom = releasedBom()
        val part = other.releasedPart()
        listOf(bom, part).forEach { assign(it) }
        submit()
        val pdmVersions = listOf(pdm.version, other.version)
        val audits = audit.list(PmsRefs.scope(id)).size

        val approved = approve().expect(200)
        version++

        assertThat(approved["projectVersion"].asLong()).isEqualTo(version)
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version)
        assertThat(listOf(pdm.version, other.version)).describedAs("PDM은 바꾸지 않는다").isEqualTo(pdmVersions)
        assertThat(baselines.count(PmsRefs.scope(id))).isEqualTo(1)
        assertThat(audit.list(PmsRefs.scope(id))).hasSize(audits + 1)
        val deliverable = jdbc.queryForMap("select deliverable_id, revision_id from pms_gate_evidence where request_id=?", approval)
            .let { Item("DELIVERABLE", it["deliverable_id"] as String, it["revision_id"] as String) }

        val full = get(url)
        assertThat(full.pinned()).containsExactly(bom, part, deliverable)
        assertThat(full["hasRestrictedItems"].asBoolean()).isFalse()
        assertThat(full["createdBy"].asText()).isEqualTo(uid(qa))
        assertThat(full["items"].map { it["usage"].textValue() }).containsExactly("EBOM", null, null)
        assertThat(full["items"].map { it["revisionLabel"].asText() }).containsExactly("A", "A", "v1")
        assertThat(full["items"].map { it["name"].asText() }).allSatisfy { assertThat(it).isNotBlank() }

        assertThat(full.fieldNames().asSequence().toList())
            .containsExactly("projectVersion", "baselineId", "gateId", "createdBy", "createdAt", "items", "hasRestrictedItems")
        assertThat(full["items"][0].fieldNames().asSequence().toList()).containsExactly("ref", "name", "revisionLabel", "usage")

        // 한 범위만 읽는 사람, 어느 범위도 못 읽는 사람, 멤버가 아닌 ADMIN.
        other.member(engineer, "VIEWER")
        assertThat(get(url, engineer).pinned()).containsExactly(part, deliverable)
        assertThat(get(url, engineer)["hasRestrictedItems"].asBoolean()).isTrue()
        assertThat(get(url, login(SystemRole.ADMIN))).isEqualTo(full)
        for (login in listOf(qa, viewer)) {
            assertThat(get(url, login).pinned()).containsExactly(deliverable)
            assertThat(get(url, login)["hasRestrictedItems"].asBoolean()).isTrue()
            val visible = approved.toString() +
                listOf(url, "$path/audit", "$path/gates", "$path/gates/$gate/check", targetsPath).joinToString { get(it, login).toString() }
            assertThat(visible).doesNotContain(bom.id, bom.revisionId, part.id, part.revisionId, pdm.id, other.id, "\"PDM\"", "EBOM", "품목 P-")
        }
        assertThat(get("/approvals/$approval", qa).toString()).doesNotContain(bom.id, part.id, pdm.id, other.id, "\"PDM\"")
        call("GET", url, outsider, null).expect(403)
    }

    @Test
    fun `읽을 수 없는 항목이 몇 개든 응답의 모양이 같다`() {
        fun masked(count: Int): Map<String, Any?> {
            newProject()
            repeat(count) { assign(pdm.releasedPart()) }
            submit()
            pass()
            val baseline = get(url, qa)
            return mapOf("fields" to baseline.fieldNames().asSequence().toList(), "items" to baseline["items"].size(), "restricted" to baseline["hasRestrictedItems"])
        }

        assertThat(masked(3)).isEqualTo(masked(1))
    }

    @Test
    fun `결재 중에 새 발행본이 나오면 최종 승인이 막히고 다시 지정해 상신하면 통과한다`() {
        val bom = releasedBom()
        val target = assign(bom)["id"].asText()
        submit()
        val first = approval
        val next = pdm.rerelease(bom)

        assertRestricted(blocked(), bom, next)

        // 조건 확인도 읽을 수 있는 사람에게만 상세를 준다.
        val check = get("$path/gates/$gate/check")
        assertThat(check.codes()).containsExactly("EVIDENCE_CHANGED")
        assertThat(check["violations"].single()["entityId"].asText()).isEqualTo(bom.id)
        assertThat(get("$path/gates/$gate/check", qa).codes()).containsExactly("HOOK_VIOLATION")

        write("/approvals/$first/reject", mapOf("comment" to "다시"), 200, login = qa)
        write("$targetsPath/$target", emptyMap<String, Any>(), 200, "DELETE")
        assign(next)
        approval = write("$path/gates/$gate/submit", line(), 200)["id"].asText()
        pass()
        assertThat(get(url).pinned()).contains(next).doesNotContain(bom)
        assertThat(evidenceOf(first).single()["revision_id"]).isEqualTo(bom.revisionId)
    }

    @Test
    fun `결재자가 읽을 수 있는 대상만 막힌 이유의 상세를 준다`() {
        val other = newPdmScope()
        other.member(pm, "EDITOR")
        val mine = pdm.releasedPart()
        val hidden = List(2) { other.releasedPart() }
        (hidden + mine).forEach { assign(it) }
        submit()
        pdm.rerelease(mine)
        hidden.forEach { other.rerelease(it) }
        pdm.member(qa, "VIEWER")

        val reply = blocked()

        assertThat(reply.codes()).containsExactly("EVIDENCE_CHANGED", "HOOK_VIOLATION")
        assertThat(reply["violations"][0]["entityId"].asText()).isEqualTo(mine.id)
        assertThat(reply["violations"][0]["field"].asText()).isEqualTo("pdmTargets")
        hidden.forEach { assertThat(reply.toString()).doesNotContain(it.id, it.revisionId) }
        assertThat(reply["violations"][1].fieldNames().asSequence().toSet()).containsExactlyInAnyOrder("code", "message")
    }

    @Test
    fun `새 초안이나 다른 객체의 발행은 막지 않고, 통과한 뒤의 발행은 기준선을 바꾸지 않는다`() {
        val part = pdm.releasedPart()
        assign(part)
        submit()
        val draft = pdm.revise(part)
        pdm.releasedPart()

        pass()

        val before = get(url)
        assertThat(before.pinned()).contains(part)
        pdm.release(draft, from = mapOf(part.id to part.revisionId))
        assertThat(get(url)).isEqualTo(before)
    }

    @Test
    fun `상신자가 PDM 권한을 잃어도 승인되고 기준선에서 빠지지 않는다`() {
        val part = pdm.releasedPart()
        assign(part)
        submit()
        pdm.member(pm, null)

        pass()

        assertThat(get(url)["hasRestrictedItems"].asBoolean()).isTrue()
        pdm.member(pm, "VIEWER")
        assertThat(get(url).pinned()).contains(part)
    }

    @Test
    fun `참여자가 실패하면 결재와 기준선과 감사가 모두 되돌아간다`() {
        val part = pdm.releasedPart()
        assign(part)
        submit()

        events.failGate = gate
        val failed = blocked(status = 500)
        assertThat(failed.toString()).doesNotContain(part.id, part.revisionId, pdm.id)
        events.failGate = null

        duplicate.on = true
        assertRestricted(blocked(), part)
        duplicate.on = false

        pass()
        assertThat(get(url).pinned()).contains(part)
    }

    @Test
    fun `BaselineGatePassParticipant 실행 이후 예외가 나면 기준선과 항목과 결재와 감사가 모두 롤백된다`() {
        val part = pdm.releasedPart()
        assign(part)
        submit()
        fun counts() = listOf("core_baseline", "core_baseline_item", "core_audit_log").map { table ->
            jdbc.queryForObject("select count(*) from $table", Long::class.java)!!
        }
        val beforeCounts = counts()

        postBaselineFailure.failGate = gate
        val failed = blocked(status = 500)
        assertThat(failed.toString()).doesNotContain(part.id, part.revisionId, pdm.id)
        val rolledBackBaselineId = checkNotNull(postBaselineFailure.seenBaselineId) { "BaselineGatePassParticipant 이후 훅이 실행돼야 한다" }
        assertThat(jdbc.queryForObject("select count(*) from core_baseline where id=?", Long::class.java, rolledBackBaselineId)).isZero()
        assertThat(jdbc.queryForObject("select count(*) from core_baseline_item where baseline_id=?", Long::class.java, rolledBackBaselineId)).isZero()
        assertThat(counts()).isEqualTo(beforeCounts)
        assertThat(jdbc.queryForObject("select status from core_approval_request where id=?", String::class.java, approval)).isEqualTo("PENDING")
        assertThat(jdbc.queryForObject("select status from core_approval_step where request_id=? and seq=1", String::class.java, approval)).isEqualTo("PENDING")

        postBaselineFailure.failGate = null
        postBaselineFailure.seenBaselineId = null
        pass()
        assertThat(get(url).pinned()).contains(part)
    }

    @Test
    fun `고정한 목록이 지정 목록과 다르거나 대상이 그 범위에 없으면 통과하지 않는다`() {
        val part = pdm.releasedPart()
        assign(part)
        assign(pdm.releasedPart())
        submit()
        val other = newPdmScope()

        val row = jdbc.queryForMap("select * from pms_gate_pdm_evidence where request_id=? and target_id=?", approval, part.id)
        jdbc.update("delete from pms_gate_pdm_evidence where id=?", row["id"])
        assertRestricted(blocked(), part)
        for (login in listOf(pm, qa)) assertThat(get("$path/gates/$gate/check", login).codes()).containsExactly("HOOK_VIOLATION")
        jdbc.update("insert into pms_gate_pdm_evidence (${row.keys.joinToString()}) values (${row.keys.joinToString { "?" }})", *row.values.toTypedArray())

        for (table in listOf("pms_gate_pdm_evidence", "pms_gate_pdm_target")) jdbc.update("update $table set pdm_scope_id=? where target_id=?", other.id, part.id)
        assertRestricted(blocked(), part)
        for (table in listOf("pms_gate_pdm_evidence", "pms_gate_pdm_target")) jdbc.update("update $table set pdm_scope_id=? where target_id=?", pdm.id, part.id)
        pass()
    }

    @Test
    fun `최종 승인만 결재 요청보다 먼저 PDM을 범위 순으로 잠근다`() {
        val other = newPdmScope()
        other.member(pm, "VIEWER")
        val second = login().also { write("$path/members/${uid(it)}", mapOf("role" to "APPROVER"), 200, "PUT") }
        listOf(other.releasedPart(), pdm.releasedPart()).forEach { assign(it) }
        prepareEvidence()
        approval = write("$path/gates/$gate/submit", mapOf("approverIds" to listOf(uid(qa), uid(second))), 200)["id"].asText()

        val middle = sql.capture { pass() }
        assertThat(middle.statements.filter { it.touches("pdm_scope") || it.touches("pdm_part") }).isEmpty()
        // 이미 승인한 사람은 PDM을 잠그지 않고 거절한다.
        val again = sql.capture { call("POST", "/approvals/$approval/approve", qa).expect(403) }
        assertThat(again.statements.filter { it.touches("pdm_scope") }).isEmpty()

        val locks = sql.capture { call("POST", "/approvals/$approval/approve", second).expect(200) }.statements.filter { it.isForUpdate }
        val order = listOf("pms_project", "pdm_scope", "pdm_part", "core_revision", "core_approval_request", "core_approval_step")
            .map { table -> locks.indexOfFirst { it.touches(table) } }
        assertThat(order).describedAs(locks.toString()).doesNotContain(-1).isSorted()
        assertThat(locks.indexOfLast { it.touches("pdm_scope") || it.touches("pdm_part") || it.touches("core_revision") }).isLessThan(order[4])
    }

    @Test
    fun `동시에 최종 승인하면 한 건만 성공하고 기준선도 한 건이다`() {
        val part = pdm.releasedPart()
        assign(part)
        submit()

        val results = race({ approve() }, { approve() })

        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        assertThat(results.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
        version++
        assertThat(baselines.count(PmsRefs.scope(id))).isEqualTo(1)
        assertThat(get(url).pinned().count { it == part }).isEqualTo(1)
    }

    @Test
    fun `PDM 대상이 없으면 승인은 PDM을 읽지 않고 기준선 응답의 필드가 그대로다`() {
        submit()

        val captured = sql.capture { pass() }

        assertThat(captured.statements.filter { it.touches("pdm_scope") || it.touches("pdm_part") || it.touches("pdm_bom") }).isEmpty()
        val baseline = get(url)
        assertThat(baseline.fieldNames().asSequence().toList()).containsExactly("projectVersion", "baselineId", "gateId", "createdBy", "createdAt", "items")
        assertThat(baseline["items"].single().fieldNames().asSequence().toList()).containsExactly("ref", "name", "revisionLabel")
    }
}
