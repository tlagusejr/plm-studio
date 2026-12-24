package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.revision.CoreRevision
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.FileMetaInput
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionNumber
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.SystemRole
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import java.util.UUID

/** 통과한 게이트의 기준선 조회. 실제 산출물·결재로 게이트를 통과시킨 뒤 HTTP로 확인한다. */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class GateBaselineHttpTest : ProjectFixture() {
    private val url get() = "$path/gates/$gate/baseline"

    @Test
    fun `통과한 게이트의 기준선은 만든 시각과 사람, 고정된 산출물 개정을 담는다`() {
        passGate()
        val passed = get("$path/gates")["items"][0]
        val pinned = jdbc.queryForMap("select deliverable_id, revision_id from pms_gate_evidence where request_id=?", approval)

        val baseline = get(url)

        assertThat(baseline["projectVersion"].asLong()).isEqualTo(version)
        assertThat(baseline["baselineId"]).isEqualTo(passed["baselineId"])
        assertThat(baseline["gateId"].asText()).isEqualTo(gate)
        assertThat(baseline["createdBy"].asText()).isEqualTo(uid(qa))
        assertThat(baseline["createdAt"].asText()).isNotBlank()
        val item = baseline["items"].single()
        assertThat(item["ref"]["module"].asText()).isEqualTo("PMS")
        assertThat(item["ref"]["entityType"].asText()).isEqualTo("DELIVERABLE")
        assertThat(item["ref"]["entityId"].asText()).isEqualTo(pinned["deliverable_id"])
        assertThat(item["ref"]["revisionId"].asText()).isEqualTo(pinned["revision_id"])
        assertThat(item["name"].asText()).isEqualTo("근거")
        assertThat(item["revisionLabel"].asText()).isEqualTo("v1")
    }

    @Test
    fun `산출물에 새 개정이 생겨도 고정된 개정이 그대로 보인다`() {
        passGate()
        val before = get(url)
        val deliverable = before["items"].single()["ref"]["entityId"].asText()

        // 통과한 게이트의 산출물은 HTTP로 개정할 수 없으므로 서비스로 새 개정을 직접 만들고 최신 개정으로 잇는다.
        val latest = tx.execute {
            val created = lifecycle.create(
                CreateRevisionCommand(
                    PmsRefs.deliverable(deliverable), PmsRefs.scope(id), null,
                    FileMetaInput("file-v2.pdf", 6, "b".repeat(64)), users.findActiveActor(engineer)!!, RevisionChange.NEW_REVISION,
                ),
            )
            jdbc.update("update pms_deliverable set current_revision_id=? where id=?", created.id, deliverable)
            created
        }!!

        assertThat(latest.revisionLabel).isEqualTo("v2")
        assertThat(get("$path/deliverables")["items"].single()["currentRevision"]["revNo"].asInt()).isEqualTo(2)
        assertThat(get(url)).isEqualTo(before)
    }

    @Test
    fun `프로젝트를 읽을 수 있는 사람만 조회한다`() {
        passGate()
        val admin = users.create(UUID.randomUUID().toString(), "관리자", SystemRole.ADMIN).login
        val expected = get(url)

        for (login in listOf(engineer, qa, viewer, admin)) assertThat(get(url, login)).describedAs(login).isEqualTo(expected)
        assertThat(call("GET", url, outsider, null).expect(403)["code"].asText()).isEqualTo("FORBIDDEN")
        call("GET", url, null, null).expect(401)
    }

    @Test
    fun `통과 전 게이트, 다른 프로젝트의 게이트, 없는 게이트는 404다`() {
        passGate()
        val gates = get("$path/gates")["items"]
        assertThat(gates[1]["status"].asText()).isEqualTo("OPEN")
        assertThat(gates[2]["status"].asText()).isEqualTo("LOCKED")
        for (other in listOf(gates[1]["id"].asText(), gates[2]["id"].asText(), UUID.randomUUID().toString(), "not-a-uuid")) {
            assertThat(call("GET", "$path/gates/$other/baseline", pm, null).expect(404)["code"].asText()).describedAs(other).isEqualTo("NOT_FOUND")
        }
        // 비멤버에게는 통과 전인지 여부를 알리지 않는다.
        call("GET", "$path/gates/${gates[1]["id"].asText()}/baseline", outsider, null).expect(403)

        val passed = gate
        newProject()
        call("GET", "$path/gates/$passed/baseline", pm, null).expect(404)
    }

    @Test
    fun `결재 중인 게이트는 404다`() {
        submit()

        call("GET", url, pm, null).expect(404)
    }

    @Test
    fun `모르는 유형의 항목도 유형과 ID로 보여 준다`() {
        passGate()
        val known = get(url)["items"].single()
        val part = ExternalArtifactRef(ModuleCodes.PDM, "PART", UUID.randomUUID().toString())
        val revisionId = pin(part)

        val items = get(url)["items"]

        assertThat(items).hasSize(2)
        assertThat(items).contains(known)
        val unknown = items.single { it["ref"]["module"].asText() == "PDM" }
        assertThat(unknown["ref"]["entityType"].asText()).isEqualTo("PART")
        assertThat(unknown["ref"]["entityId"].asText()).isEqualTo(part.entityId)
        assertThat(unknown["ref"]["revisionId"].asText()).isEqualTo(revisionId)
        assertThat(unknown["name"].isNull).isTrue()
        assertThat(unknown["revisionLabel"].isNull).isTrue()
    }

    @Test
    fun `조회는 projectVersion과 데이터를 바꾸지 않는다`() {
        passGate()
        val audit = get("$path/audit")

        val captured = sql.capture { get(url) }

        assertThat(captured.selectCount).isPositive()
        assertThat(captured.statements.filter { !it.isSelect || it.isForUpdate }).isEmpty()
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version)
        assertThat(get("$path/audit")).isEqualTo(audit)
    }

    @Test
    fun `항목이 늘어도 조회 질의 수는 같다`() {
        passGate()
        get(url)
        val one = sql.capture { get(url) }
        repeat(3) { pin(PmsRefs.deliverable(UUID.randomUUID().toString())) }

        val four = sql.capture { assertThat(get(url)["items"]).hasSize(4) }

        assertThat(four.selectCount).describedAs(four.toString()).isEqualTo(one.selectCount)
    }

    /** 새 개정을 만들어 기준선에 항목으로 직접 넣는다. */
    private fun pin(ref: ExternalArtifactRef): String {
        val revisionId = tx.execute { revisions.saveAndFlush(CoreRevision(ref, RevisionNumber("A", 1), 1, uid(pm), null)).id }!!
        jdbc.update(
            "insert into core_baseline_item (baseline_id, object_module, object_type, object_id, revision_id) values (?,?,?,?,?)",
            get(url)["baselineId"].asText(), ref.module, ref.entityType, ref.entityId, revisionId,
        )
        return revisionId
    }

    private fun passGate() {
        submit()
        approve().expect(200)
        version++
    }
}
