package studio.plm.it.project

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.audit.AuditLogService
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.SystemRole
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import java.util.UUID

/** 게이트의 PDM 대상 지정·해제·조회와 상신. 품목·BOM은 실제 ECO로 발행한다. */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class GatePdmTargetHttpTest : GatePdmTargetFixture() {
    private fun JsonNode.codes() = this["violations"].map { it["code"].asText() }

    private fun pdmAudits(login: String = pm) = get("$path/audit", login)["items"].filter { it["subjectRef"]["module"].asText() == "PDM" }

    /** 프로젝트의 두 번째 PM. PDM 범위에는 넣지 않는다. */
    private fun otherPm(role: SystemRole = SystemRole.USER): String =
        login(role).also { write("$path/members/${uid(it)}", mapOf("role" to "PM"), 200, "PUT") }

    @Test
    fun `품목과 BOM을 지정하고 조회하고 해제하면 버전이 1씩 오르고 감사가 남는다`() {
        val child = pdm.part()
        val root = pdm.part()
        val bom = pdm.bom(root, child)
        pdm.release(child, root, bom)

        val part = assign(root)
        val ebom = assign(bom)

        val listed = targets()
        assertThat(listed["projectVersion"].asLong()).isEqualTo(version)
        assertThat(listed["hasRestrictedItems"].asBoolean()).isFalse()
        assertThat(listed["items"].toList()).containsExactlyInAnyOrder(part, ebom)
        assertThat(part["ref"]["module"].asText()).isEqualTo("PDM")
        assertThat(part["ref"]["entityType"].asText()).isEqualTo("PART")
        assertThat(part["ref"]["entityId"].asText()).isEqualTo(root.id)
        assertThat(part["ref"]["revisionId"].asText()).isEqualTo(root.revisionId)
        assertThat(part["scopeId"].asText()).isEqualTo(pdm.id)
        assertThat(part["name"].asText()).startsWith("품목 P-")
        assertThat(part["revisionLabel"].asText()).isEqualTo("A")
        assertThat(part["createdBy"].asText()).isEqualTo(uid(pm))
        assertThat(part["usage"].isNull).isTrue()
        assertThat(ebom["usage"].asText()).isEqualTo("EBOM")
        assertThat(ebom["ref"]["entityId"].asText()).isEqualTo(bom.id)
        val pdmVersion = pdm.version

        assertThat(write("$targetsPath/${part["id"].asText()}", emptyMap<String, Any>(), 200, "DELETE")["id"]).isEqualTo(part["id"])

        assertThat(targets()["items"].toList()).containsExactly(ebom)
        val audits = pdmAudits()
        // 테스트 시계가 멈춰 있어 순서는 보지 않는다.
        assertThat(audits.map { listOf(it["action"].asText(), it["subjectRef"], it["beforeState"].textValue(), it["afterState"].textValue()) }).containsExactlyInAnyOrder(
            listOf("GATE_PDM_TARGET_ADDED", part["ref"], null, "gateId=$gate"),
            listOf("GATE_PDM_TARGET_ADDED", ebom["ref"], null, "gateId=$gate"),
            listOf("GATE_PDM_TARGET_REMOVED", part["ref"], "gateId=$gate", null),
        )
        assertThat(audits.map { it["actorId"].asText() }).containsOnly(uid(pm))
        assertThat(pdm.version).describedAs("PDM은 바꾸지 않는다").isEqualTo(pdmVersion)
        assign(root)
    }

    @Test
    fun `PDM을 읽을 수 없는 사람에게는 접근 제한 표시만 보인다`() {
        val other = newPdmScope()
        other.member(pm, "VIEWER")
        val mine = List(2) { pdm.releasedPart() }
        val theirs = other.releasedPart()
        val assigned = (mine + theirs).map { assign(it) }
        pdm.member(engineer, "VIEWER")
        val admin = login(SystemRole.ADMIN)

        // 한 범위만 읽는 사람, 어느 범위도 못 읽는 사람, 멤버가 아닌 ADMIN.
        assertThat(targets(engineer)["items"].toList()).containsExactlyInAnyOrderElementsOf(assigned.take(2))
        assertThat(targets(engineer)["hasRestrictedItems"].asBoolean()).isTrue()
        assertThat(targets(qa).toString()).isEqualTo("""{"projectVersion":$version,"items":[],"hasRestrictedItems":true}""")
        assertThat(targets(admin)["items"].toList()).containsExactlyInAnyOrderElementsOf(assigned)
        assertThat(targets(admin)["hasRestrictedItems"].asBoolean()).isFalse()
        call("GET", targetsPath, outsider, null).expect(403)
        call("GET", targetsPath, null, null).expect(401)

        assertThat(get("$path/audit", pm)["hasRestrictedItems"].asBoolean()).isFalse()
        assertThat(pdmAudits(pm)).hasSize(3)
        assertThat(pdmAudits(engineer).map { it["subjectRef"]["entityId"].asText() }).containsExactlyInAnyOrder(mine[0].id, mine[1].id)
        assertThat(get("$path/audit", engineer)["hasRestrictedItems"].asBoolean()).isTrue()
        assertThat(pdmAudits(qa)).isEmpty()
        assertThat(get("$path/audit", qa)["hasRestrictedItems"].asBoolean()).isTrue()
        assertThat(pdmAudits(admin)).hasSize(3)

        val visible = listOf(targetsPath, "$path/audit", "$path/gates", "$path/gates/$gate/check", "$path/links").joinToString { get(it, qa).toString() }
        (mine + theirs).forEach { assertThat(visible).doesNotContain(it.id, it.revisionId) }
        assigned.forEach { assertThat(visible).doesNotContain(it["id"].asText(), it["number"].asText()) }
        assertThat(visible).doesNotContain(pdm.id, other.id, "\"PDM\"", "GATE_PDM_TARGET")
    }

    @Test
    fun `감사 기록은 가린 만큼 더 오래된 기록으로 채운다`() {
        val restricted = pdm.releasedPart()
        val actor = uid(pm)
        fun record(times: Int) = tx.executeWithoutResult {
            repeat(times) { audit.record(actor, PmsRefs.scope(id), PmsRefs.gate(gate), "FILLER") }
        }
        record(AuditLogService.DEFAULT_LIMIT)
        repeat(2) { write("$targetsPath/${assign(restricted)["id"].asText()}", emptyMap<String, Any>(), 200, "DELETE") }

        val visible = get("$path/audit", qa)
        assertThat(visible["items"]).hasSize(AuditLogService.DEFAULT_LIMIT)
        assertThat(visible["items"].map { it["subjectRef"]["module"].asText() }).containsOnly("PMS")
        assertThat(visible["hasRestrictedItems"].asBoolean()).isTrue()
        assertThat(get("$path/audit", pm)["items"]).hasSize(AuditLogService.DEFAULT_LIMIT)
    }

    @Test
    fun `대상이 없는 프로젝트의 감사와 목록에는 접근 제한 표시가 없다`() {
        for (login in listOf(pm, qa, viewer)) {
            assertThat(get("$path/audit", login)["hasRestrictedItems"].asBoolean()).isFalse()
            assertThat(targets(login)["hasRestrictedItems"].asBoolean()).isFalse()
            assertThat(targets(login)["items"]).isEmpty()
        }
    }

    @Test
    fun `볼 수 없는 대상은 없는 대상과 같은 404다`() {
        val hidden = newPdmScope()
        val released = hidden.releasedPart()
        val draft = hidden.part()
        val mine = pdm.releasedPart()
        val another = pdm.releasedPart()
        val missing = UUID.randomUUID().toString()

        val replies = unchanged {
            listOf(
                released, draft, Item("PART", missing, missing), Item("PART", mine.id, missing), Item("PART", mine.id, another.revisionId),
                Item("BOM", mine.id, mine.revisionId), Item("PART", mine.id.uppercase(), mine.revisionId),
                Item("PART", mine.id, mine.revisionId.uppercase()), Item("PART", "not-a-uuid", mine.revisionId),
            ).map { tryAssign(it).expect(404) }
        }

        assertThat(replies.map { Triple(it["code"].asText(), it["message"].asText(), it["violations"].size()) }.toSet()).hasSize(1)
        assertThat(replies.first()["code"].asText()).isEqualTo("NOT_FOUND")
    }

    @Test
    fun `읽을 수 있어도 발행 전이거나 최신 발행본이 아니면 400과 이유를 준다`() {
        val draft = pdm.part()
        val old = pdm.releasedPart()
        val latest = pdm.rerelease(old)
        val next = pdm.revise(latest)

        unchanged {
            assertThat(tryAssign(draft).expect(400).codes()).containsExactly("COMPONENT_NOT_RELEASED")
            assertThat(tryAssign(next).expect(400).codes()).containsExactly("COMPONENT_NOT_RELEASED")
            assertThat(tryAssign(old).expect(400).codes()).containsExactly("REVISION_NOT_LATEST")
            val noRevision = call("POST", targetsPath, body = mapOf("entityType" to "PART", "entityId" to latest.id)).expect(400)
            assertThat(noRevision["violations"].single()["code"].asText()).isEqualTo("PIN_REVISION_REQUIRED")
            assertThat(noRevision["violations"].single()["field"].asText()).isEqualTo("revisionId")
            for (type in listOf("DOCUMENT", "ECO", "part")) {
                assertThat(call("POST", targetsPath, body = latest.body + ("entityType" to type)).expect(400)["violations"].single()["field"].asText()).isEqualTo("entityType")
            }
        }
        // 새 초안이 있어도 최신 발행본은 지정할 수 있다.
        assign(latest)
    }

    @Test
    fun `한 객체는 한 번만 지정하고, 볼 수 없는 사람에게는 이미 지정했는지 알리지 않는다`() {
        val part = pdm.releasedPart()
        assign(part)
        val blind = otherPm()
        val next = pdm.rerelease(part)

        unchanged {
            assertThat(tryAssign(part).expect(400).codes()).containsExactly("REVISION_NOT_LATEST")
            assertThat(tryAssign(next).expect(409)["code"].asText()).isEqualTo("DUPLICATE")
            for (item in listOf(part, next)) tryAssign(item, blind).expect(404)
        }

        write("$targetsPath/${targets()["items"].single()["id"].asText()}", emptyMap<String, Any>(), 200, "DELETE")
        assign(next)
        unchanged { assertThat(tryAssign(next).expect(409)["code"].asText()).isEqualTo("DUPLICATE") }
    }

    @Test
    fun `프로젝트 PM이면서 PDM 범위의 멤버인 사람만 지정하고 해제하고 상신한다`() {
        val part = pdm.releasedPart()
        val target = assign(part)["id"].asText()
        prepareEvidence()
        val admin = otherPm(SystemRole.ADMIN)
        val blind = otherPm()
        pdm.member(engineer, "MANAGER")
        val fresh = pdm.releasedPart()

        unchanged {
            // PDM 멤버라도 프로젝트 PM이 아니면 못 한다.
            tryAssign(fresh, engineer).expect(403)
            call("DELETE", "$targetsPath/$target", engineer).expect(403)
            for (login in listOf(admin, blind)) {
                tryAssign(fresh, login).expect(404)
                val hidden = call("DELETE", "$targetsPath/$target", login).expect(404)
                val missing = call("DELETE", "$targetsPath/${UUID.randomUUID()}", login).expect(404)
                assertThat(hidden["message"]).isEqualTo(missing["message"])
                // 버전이 낡았어도 권한이 먼저다.
                for (v in listOf(version, version - 1)) {
                    val denied = call("POST", "$path/gates/$gate/submit", login, v, line()).expect(403)
                    assertThat(denied["code"].asText()).isEqualTo("FORBIDDEN")
                    assertThat(denied["violations"]).isEmpty()
                    assertThat(denied.toString()).doesNotContain(part.id, part.revisionId, pdm.id)
                }
            }
        }
        // ADMIN은 멤버가 아니어도 읽기는 한다.
        assertThat(targets(admin)["items"]).hasSize(1)
        assertThat(targets(blind)["items"]).isEmpty()

        pdm.member(blind, "VIEWER")
        write("$targetsPath/$target", emptyMap<String, Any>(), 200, "DELETE", blind)
        assign(fresh, blind)
        write("$path/gates/$gate/submit", line(), 200, login = blind)
    }

    @Test
    fun `If-Match가 없거나 낡았거나 게이트가 맞지 않으면 바뀌지 않는다`() {
        val part = pdm.releasedPart()
        val target = assign(part)["id"].asText()
        val next = pdm.releasedPart()
        val gates = get("$path/gates")["items"].map { it["id"].asText() }

        unchanged {
            assertThat(call("POST", targetsPath, pm, null, next.body).expect(400).codes()).containsExactly("IF_MATCH_REQUIRED")
            assertThat(tryAssign(next, v = version - 1).expect(409)["code"].asText()).isEqualTo("STALE_VERSION")
            assertThat(call("DELETE", "$targetsPath/$target", pm, version - 1).expect(409)["code"].asText()).isEqualTo("STALE_VERSION")
            call("POST", "$path/gates/${UUID.randomUUID()}/pdm-targets", body = next.body).expect(404)
            call("GET", "$path/gates/${UUID.randomUUID()}/pdm-targets", v = null).expect(404)
            call("DELETE", "$path/gates/${gates[1]}/pdm-targets/$target").expect(404)
            assertThat(call("POST", "$path/gates/${gates[1]}/pdm-targets", body = next.body).expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION")
        }

        write("$path/cancel", mapOf("reason" to "중단"), 200)
        unchanged {
            assertThat(tryAssign(next).expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION")
            assertThat(call("DELETE", "$targetsPath/$target").expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION")
        }
    }

    @Test
    fun `상신하면 지정 목록이 결재 요청과 함께 고정되고 결재 중에는 바꿀 수 없다`() {
        val other = newPdmScope()
        other.member(pm, "VIEWER")
        val child = pdm.part()
        val root = pdm.part()
        val bom = pdm.bom(root, child)
        pdm.release(child, root, bom)
        val parts = listOf(root, bom, other.releasedPart())
        val target = parts.map { assign(it) }.first()["id"].asText()
        val versions = listOf(pdm.version, other.version)

        submit()

        assertThat(evidenceOf(approval).map { Item(it["target_type"] as String, it["target_id"] as String, it["revision_id"] as String) to it["pdm_scope_id"] })
            .containsExactlyInAnyOrder(root to pdm.id, bom to pdm.id, parts.last() to other.id)
        assertThat(listOf(pdm.version, other.version)).describedAs("PDM 범위는 잠그기만 한다").isEqualTo(versions)
        val next = pdm.releasedPart()
        unchanged {
            assertThat(tryAssign(next).expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION")
            assertThat(call("DELETE", "$targetsPath/$target").expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION")
        }
        assertThat(targets()["items"]).hasSize(3)
    }

    @Test
    fun `새로 발행된 BOM도 상신을 막는다`() {
        val child = pdm.part()
        val root = pdm.part()
        val bom = pdm.bom(root, child)
        pdm.release(child, root, bom)
        assign(bom)
        prepareEvidence()
        pdm.rerelease(bom)

        val blocked = unchanged { call("POST", "$path/gates/$gate/submit", body = line()).expect(409) }
        assertThat(blocked.codes()).containsExactly("EVIDENCE_CHANGED")
        assertThat(blocked["violations"].single()["entityId"].asText()).isEqualTo(bom.id)
    }

    @Test
    fun `결재자가 여럿이면 중간 승인은 되고 마지막 승인만 막힌다`() {
        val second = login().also { write("$path/members/${uid(it)}", mapOf("role" to "APPROVER"), 200, "PUT") }
        assign(pdm.releasedPart())
        prepareEvidence()
        approval = write("$path/gates/$gate/submit", mapOf("approverIds" to listOf(uid(qa), uid(second))), 200)["id"].asText()

        write("/approvals/$approval/approve", emptyMap<String, Any>(), 200, login = qa)

        val blocked = unchanged { call("POST", "/approvals/$approval/approve", second).expect(409) }
        assertThat(blocked.codes()).containsExactly("HOOK_VIOLATION")
        write("/approvals/$approval/reject", mapOf("comment" to "다시"), 200, login = second)
    }

    @Test
    fun `PDM 대상이 있는 요청의 최종 승인은 막히고 반려와 회수는 된다`() {
        val part = pdm.releasedPart()
        assign(part)
        submit()
        val first = approval

        val blocked = unchanged { approve().expect(409) }

        assertThat(blocked["code"].asText()).isEqualTo("GATE_BLOCKED")
        assertThat(blocked["violations"].single()["code"].asText()).isEqualTo("HOOK_VIOLATION")
        assertThat(blocked["violations"].single().has("entityId")).isFalse()
        assertThat(blocked.toString()).doesNotContain(part.id, part.revisionId, pdm.id)
        assertPending()
        // 결재 중에는 누가 봐도 아직 통과할 수 없다고 나온다.
        for (login in listOf(pm, qa)) {
            val check = get("$path/gates/$gate/check", login)
            assertThat(check["eligible"].asBoolean()).isFalse()
            assertThat(check.codes()).containsExactly("HOOK_VIOLATION")
        }

        write("/approvals/$first/reject", mapOf("comment" to "다시"), 200, login = qa)
        assertThat(get("$path/gates")["items"][0]["status"].asText()).isEqualTo("OPEN")
        assertThat(get("$path/gates/$gate/check", qa)["eligible"].asBoolean()).isTrue()

        val second = write("$path/gates/$gate/submit", line(), 200)["id"].asText()
        write("/approvals/$second/withdraw", emptyMap<String, Any>(), 200)
        val removed = targets()["items"].single()["id"].asText()
        write("$targetsPath/$removed", emptyMap<String, Any>(), 200, "DELETE")

        // 끝난 요청의 목록은 대상을 지워도 남는다.
        for (request in listOf(first, second)) assertThat(evidenceOf(request).single()["revision_id"]).isEqualTo(part.revisionId)

        // 대상이 없는 요청은 지금처럼 통과한다.
        approval = write("$path/gates/$gate/submit", line(), 200)["id"].asText()
        assertThat(evidenceOf(approval)).isEmpty()
        approve().expect(200)
        version++
        assertThat(get("$path/gates")["items"][0]["status"].asText()).isEqualTo("PASSED")
        // 통과한 게이트에는 지정할 수 없다.
        unchanged { assertThat(tryAssign(part).expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION") }
    }

    @Test
    fun `지정한 뒤 새 발행본이 나오면 상신이 막히고 다시 지정하면 상신된다`() {
        val part = pdm.releasedPart()
        val stable = pdm.releasedPart()
        val target = assign(part)["id"].asText()
        assign(stable)
        prepareEvidence()
        pdm.revise(stable)
        assertThat(get("$path/gates/$gate/check")["eligible"].asBoolean()).describedAs("새 초안은 영향이 없다").isTrue()
        val next = pdm.rerelease(part)

        val blocked = unchanged { call("POST", "$path/gates/$gate/submit", body = line()).expect(409) }
        assertThat(blocked["code"].asText()).isEqualTo("GATE_BLOCKED")
        val violation = blocked["violations"].single()
        assertThat(violation["code"].asText()).isEqualTo("EVIDENCE_CHANGED")
        assertThat(violation["field"].asText()).isEqualTo("pdmTargets")
        assertThat(violation["entityId"].asText()).isEqualTo(part.id)

        // 읽을 수 있으면 같은 상세, 없으면 일반 위반 하나다.
        assertThat(get("$path/gates/$gate/check")["violations"].toList()).containsExactly(violation)
        assertThat(get("$path/gates")["items"][0]["violations"].toList()).containsExactly(violation)
        val masked = get("$path/gates/$gate/check", qa)
        assertThat(masked["eligible"].asBoolean()).isFalse()
        assertThat(masked["violations"].single()["code"].asText()).isEqualTo("HOOK_VIOLATION")
        assertThat(masked["violations"].single().fieldNames().asSequence().toSet()).containsExactlyInAnyOrder("code", "message")
        assertThat(get("$path/gates", qa)["items"][0]["violations"]).isEqualTo(masked["violations"])

        write("$targetsPath/$target", emptyMap<String, Any>(), 200, "DELETE")
        assign(next)
        write("$path/gates/$gate/submit", line(), 200)
    }

    @Test
    fun `볼 수 없는 대상 여러 개가 맞지 않아도 일반 위반은 하나다`() {
        val parts = List(2) { pdm.releasedPart() }
        parts.forEach { assign(it) }
        prepareEvidence()
        parts.forEach { pdm.rerelease(it) }

        assertThat(get("$path/gates/$gate/check").codes()).containsExactly("EVIDENCE_CHANGED", "EVIDENCE_CHANGED")
        assertThat(get("$path/gates/$gate/check", qa).codes()).containsExactly("HOOK_VIOLATION")
    }

    @Test
    fun `상신자가 PDM 권한을 잃어도 결재는 이어지고, 열린 게이트의 상신은 막힌다`() {
        val part = pdm.releasedPart()
        assign(part)
        submit()
        pdm.member(pm, null)

        assertThat(targets()["items"]).isEmpty()
        assertThat(targets()["hasRestrictedItems"].asBoolean()).isTrue()
        write("/approvals/$approval/withdraw", emptyMap<String, Any>(), 200)

        unchanged { call("POST", "$path/gates/$gate/submit", body = line()).expect(403) }
        pdm.member(pm, "VIEWER")
        write("$path/gates/$gate/submit", line(), 200)
    }
}
