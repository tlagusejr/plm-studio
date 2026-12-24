package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.core.testkit.SqlCaptureResult
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.Locale
import java.util.UUID

/** ECR(왜 바꾸는가)과 ECO(어떻게 바꾸는가) 분리의 실제 조립 HTTP 계약. 대상은 ECO로 발행한 실제 개정이다. */
@PdmIntegrationTest
class EcrHttpTest(@Autowired private val jdbc: JdbcTemplate) : PdmFixture() {
    private lateinit var scope: Scope

    private class Target(val type: String, val id: String, val revisionId: String) {
        val input get() = mapOf("entityType" to type, "entityId" to id, "revisionId" to revisionId)
    }

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `ECR-01 반려와 회수는 DRAFT로 돌리고 draftRevision을 올리며 감사에 남긴다`() {
        val part = releasedPart("P-ECR-01")
        val created = createEcr("ECR-01")
        assertThat(created["status"].asText()).isEqualTo("DRAFT")
        assertThat(created["draftRevision"].asInt()).isEqualTo(1)
        assertThat(created["items"]).isEmpty()
        assertThat(created["ecoId"].isNull).isTrue()
        val id = created["id"].asText()
        putEcr(id, listOf(part))

        val first = submit(id, scope.approver)
        assertThat(first["status"].asText()).isEqualTo("IN_REVIEW")
        val before = scope.version
        call("PUT", "${scope.path}/ecrs/$id", scope.editor, before, putBody(listOf(part))).expect(409, "INVALID_TRANSITION")
        call("POST", "${scope.path}/ecrs/$id/submit", scope.editor, before, approvers(scope.approver)).expect(409, "INVALID_TRANSITION")
        decide(first["lastApprovalId"].asText(), "reject", scope.approver).expect(400, "INVALID_INPUT")
        assertThat(scope.version).isEqualTo(before)

        decide(first["lastApprovalId"].asText(), "reject", scope.approver, "근거 부족").expect(200)
        assertThat(scope.version).isEqualTo(before + 1)
        val rejected = ecr(id)
        assertThat(rejected["status"].asText()).isEqualTo("DRAFT")
        assertThat(rejected["draftRevision"].asInt()).isEqualTo(2)
        assertThat(rejected["lastApprovalId"]).isEqualTo(first["lastApprovalId"])

        putEcr(id, listOf(part), title = "보완한 요청")
        assertThat(ecr(id)["draftRevision"].asInt()).describedAs("저장은 개정 번호를 올리지 않는다").isEqualTo(2)
        val second = submit(id, scope.approver)
        assertThat(second["lastApprovalId"]).isNotEqualTo(first["lastApprovalId"])
        decide(second["lastApprovalId"].asText(), "withdraw", scope.manager).expect(403, "FORBIDDEN")
        decide(second["lastApprovalId"].asText(), "withdraw", scope.editor).expect(200)
        assertThat(ecr(id)["status"].asText()).isEqualTo("DRAFT")
        assertThat(ecr(id)["draftRevision"].asInt()).isEqualTo(3)
        decide(second["lastApprovalId"].asText(), "withdraw", scope.editor).expect(409, "INVALID_TRANSITION")

        assertThat(auditActions(id).filter { it.startsWith("PDM_ECR_") }).containsExactlyInAnyOrder(
            "PDM_ECR_CREATED", "PDM_ECR_PUT", "PDM_ECR_SUBMITTED", "PDM_ECR_REJECTED",
            "PDM_ECR_PUT", "PDM_ECR_SUBMITTED", "PDM_ECR_WITHDRAWN",
        )
    }

    @Test
    fun `ECR-02 최종 승인은 ECR만 APPROVED로 바꾸고 개정과 ECN을 만들지 않는다`() {
        val part = releasedPart("P-ECR-02")
        val doc = releasedDocument("D-ECR-02")
        val id = createEcr("ECR-02")["id"].asText()
        putEcr(id, listOf(part, doc))
        val approvalId = submit(id, scope.approver, scope.approver2)["lastApprovalId"].asText()

        val inbox = call("GET", "/approvals?box=mine", scope.approver).expect(200)["items"].single { it["id"].asText() == approvalId }
        assertThat(inbox["subjectRef"]["module"].asText()).isEqualTo("PDM")
        assertThat(inbox["subjectRef"]["entityType"].asText()).isEqualTo("ECR")
        assertThat(inbox["subjectRef"]["entityId"].asText()).isEqualTo(id)

        val revisionsBefore = count("select count(*) from core_revision")
        val partBefore = get(scope, "/parts/${part.id}")["item"]
        val docBefore = get(scope, "/documents/${doc.id}")["item"]
        val ecnsBefore = get(scope, "/ecns")["items"]

        decide(approvalId, "approve", scope.approver).expect(200)
        assertThat(ecr(id)["status"].asText()).isEqualTo("IN_REVIEW")
        decide(approvalId, "approve", scope.approver2).expect(200)

        val approved = ecr(id)
        assertThat(approved["status"].asText()).isEqualTo("APPROVED")
        assertThat(approved["draftRevision"].asInt()).isEqualTo(1)
        assertThat(approved["items"].map { it["revision"]["state"].asText() }).containsOnly("RELEASED")
        assertThat(get(scope, "/parts/${part.id}")["item"]).isEqualTo(partBefore)
        assertThat(get(scope, "/documents/${doc.id}")["item"]).isEqualTo(docBefore)
        assertThat(get(scope, "/ecns")["items"]).isEqualTo(ecnsBefore)
        assertThat(count("select count(*) from core_revision")).isEqualTo(revisionsBefore)
        assertThat(auditActions(id)).contains("PDM_ECR_APPROVED")
        decide(approvalId, "approve", scope.approver2).expect(409, "INVALID_TRANSITION")
    }

    @Test
    fun `ECR-03 역할과 소유자, 버전 확인 순서를 지킨다`() {
        val part = releasedPart("P-ECR-03")
        val id = createEcr("ECR-03")["id"].asText()
        putEcr(id, listOf(part))
        val version = scope.version
        val path = "${scope.path}/ecrs"
        val create = mapOf("number" to "ECR-X", "title" to "제목", "reason" to "사유")

        call("GET", path, null).expect(401, "UNAUTHENTICATED")
        call("GET", path, scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "$path/$id", scope.viewer).expect(200)
        listOf(scope.viewer, scope.approver, scope.outsider).forEach { call("POST", path, it, version, create).expect(403, "FORBIDDEN") }
        // 소유자가 아니면 버전이 낡아도 403, 없는 ECR은 403보다 먼저 404다.
        listOf(scope.manager, scope.editor2).forEach {
            call("PUT", "$path/$id", it, version - 1, putBody(listOf(part))).expect(403, "FORBIDDEN")
            call("POST", "$path/$id/submit", it, version, approvers(scope.approver)).expect(403, "FORBIDDEN")
        }
        call("PUT", "$path/${UUID.randomUUID()}", scope.viewer, version - 1, putBody(listOf(part))).expect(404, "NOT_FOUND")
        call("PUT", "$path/$id", scope.editor, version - 1, putBody(listOf(part))).expect(409, "STALE_VERSION")
        call("POST", "$path/$id/submit", scope.editor, version - 1, approvers(scope.approver)).expect(409, "STALE_VERSION")
        call("POST", path, scope.editor, version, mapOf("number" to " ecr-03 ", "title" to "중복", "reason" to "사유")).expect(409, "DUPLICATE")
        call("POST", path, scope.editor, version, create + ("reason" to "  ")).expect(400, "INVALID_INPUT")
        call("POST", path, scope.editor, version, create + ("reason" to "가".repeat(1001))).expect(400, "INVALID_INPUT")
        call("POST", path, scope.editor, version, mapOf("number" to "ECR-X", "title" to "제목")).expect(400, "INVALID_INPUT")
        call("POST", path, scope.editor, null, create).expect(400, "INVALID_INPUT")
        val self = call("POST", "$path/$id/submit", scope.editor, version, mapOf("approverIds" to listOf(uid(scope.editor)))).expect(400, "INVALID_INPUT")
        assertThat(self["violations"].map { it["code"].asText() }).contains("SELF_APPROVAL")
        val ineligible = call("POST", "$path/$id/submit", scope.editor, version, approvers(scope.viewer)).expect(400, "INVALID_INPUT")
        assertThat(ineligible["violations"].map { it["code"].asText() }).contains("APPROVER_NOT_ELIGIBLE")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)

        val approvalId = submit(id, scope.approver, scope.approver2)["lastApprovalId"].asText()
        listOf(scope.version - 1, scope.version).forEach {
            decide(approvalId, "approve", scope.approver2, version = it).expect(403, "FORBIDDEN")
            decide(approvalId, "approve", scope.editor, version = it).expect(403, "FORBIDDEN")
        }
        decide(approvalId, "approve", scope.approver, version = scope.version - 1).expect(409, "STALE_VERSION")
    }

    @Test
    fun `ECR-04 범위·부모가 다르거나 비표준 ID는 404이고 미발행·중복·빈 상신은 400이다`() {
        val part = releasedPart("P-ECR-04")
        val doc = releasedDocument("D-ECR-04")
        val id = createEcr("ECR-04")["id"].asText()
        val other = newScope()
        val foreign = releasedPart("P-FOREIGN", other)
        val before = scope.version
        val auditsBefore = get(scope, "/audit")["items"].size()
        fun put(vararg items: Map<String, String>) =
            call("PUT", "${scope.path}/ecrs/$id", scope.editor, before, mapOf("title" to "제목", "reason" to "사유", "items" to items.toList()))

        listOf(
            foreign.input,
            part.input + ("revisionId" to doc.revisionId),
            part.input + ("entityId" to doc.id),
            part.input + ("entityType" to "BOM"),
            part.input + ("revisionId" to UUID.randomUUID().toString()),
            part.input + ("entityId" to part.id.uppercase(Locale.ROOT)),
            part.input + ("revisionId" to part.revisionId.uppercase(Locale.ROOT)),
        ).forEach { assertThat(put(it).expect(404, "NOT_FOUND")["violations"]).isEmpty() }
        put(part.input + ("entityType" to "ECO")).expect(400, "INVALID_INPUT")
        val duplicate = put(part.input, part.input).expect(400, "INVALID_INPUT")
        assertThat(duplicate["violations"].map { it["code"].asText() }).containsExactly("DUPLICATE_VALUE")
        call("GET", "${scope.path}/ecrs/${id.uppercase(Locale.ROOT)}", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${other.path}/ecrs/$id", other.viewer).expect(404, "NOT_FOUND")
        call("POST", "${scope.path}/ecrs/${id.uppercase(Locale.ROOT)}/submit", scope.editor, before, approvers(scope.approver)).expect(404, "NOT_FOUND")
        val empty = call("POST", "${scope.path}/ecrs/$id/submit", scope.editor, before, approvers(scope.approver)).expect(400, "INVALID_INPUT")
        assertThat(empty["violations"].map { it["code"].asText() }).containsExactly("REQUIRED")
        assertThat(scope.version).isEqualTo(before)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(auditsBefore)

        val next = write(scope, "POST", "/parts/${part.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        val notReleased = call(
            "PUT", "${scope.path}/ecrs/$id", scope.editor, scope.version,
            mapOf("title" to "제목", "reason" to "사유", "items" to listOf(part.input + ("revisionId" to next["revision"]["revisionId"].asText()))),
        ).expect(400, "INVALID_INPUT")
        assertThat(notReleased["violations"].map { it["code"].asText() }).containsExactly("REFERENCE_NOT_FOUND")
        // 새 개정이 생긴 뒤에도 과거 발행 개정은 변경 요청 대상이다.
        putEcr(id, listOf(part))
        assertThat(ecr(id)["items"][0]["revision"]["revisionId"].asText()).isEqualTo(part.revisionId)
    }

    @Test
    fun `ECR-05 승인된 ECR은 빈 ECO 초안을 한 번만 만들고 ECO 진행은 ECR을 바꾸지 않는다`() {
        val part = releasedPart("P-ECR-05")
        val id = createEcr("ECR-05")["id"].asText()
        putEcr(id, listOf(part))
        val link = mapOf("number" to " eco-from-05 ")
        call("POST", "${scope.path}/ecrs/$id/eco", scope.editor, scope.version, link).expect(409, "INVALID_TRANSITION")
        val approvalId = submit(id, scope.approver)["lastApprovalId"].asText()
        call("POST", "${scope.path}/ecrs/$id/eco", scope.editor, scope.version, link).expect(409, "INVALID_TRANSITION")
        decide(approvalId, "approve", scope.approver).expect(200)
        listOf(scope.viewer, scope.approver).forEach {
            call("POST", "${scope.path}/ecrs/$id/eco", it, scope.version, link).expect(403, "FORBIDDEN")
        }
        call("POST", "${scope.path}/ecrs/$id/eco", scope.editor, scope.version - 1, link).expect(409, "STALE_VERSION")
        call("POST", "${scope.path}/ecrs/$id/eco", scope.editor, scope.version, mapOf("number" to "E".repeat(61))).expect(400, "INVALID_INPUT")
        val approved = ecr(id)

        // ECR 소유자가 아닌 편집자도 만들 수 있고, 만든 사람이 ECO 소유자다.
        val revisionsBefore = count("select count(*) from core_revision")
        val eco = write(scope, "POST", "/ecrs/$id/eco", link, scope.editor2, 201)
        assertThat(eco["number"].asText()).isEqualTo("ECO-FROM-05")
        assertThat(eco["title"]).isEqualTo(approved["title"])
        assertThat(eco["reason"]).isEqualTo(approved["reason"])
        assertThat(eco["status"].asText()).isEqualTo("DRAFT")
        assertThat(eco["ownerId"].asText()).isEqualTo(uid(scope.editor2))
        assertThat(eco["items"]).isEmpty()
        assertThat(eco["ecrId"].asText()).isEqualTo(id)
        assertThat(count("select count(*) from core_revision")).isEqualTo(revisionsBefore)
        assertThat(auditActions(id)).contains("PDM_ECR_ECO_LINKED")
        assertThat(auditActions(eco["id"].asText())).containsExactly("PDM_ECO_CREATED")
        val linked = ecr(id)
        assertThat(linked["ecoId"]).isEqualTo(eco["id"])
        assertThat(linked["ecoNumber"].asText()).isEqualTo("ECO-FROM-05")
        assertThat(linked["ecoStatus"].asText()).isEqualTo("DRAFT")
        call("POST", "${scope.path}/ecrs/$id/eco", scope.editor, scope.version, mapOf("number" to "ECO-SECOND")).expect(409, "INVALID_TRANSITION")

        val ecoId = eco["id"].asText()
        val revision = write(scope, "POST", "/parts/${part.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        write(
            scope, "PUT", "/ecos/$ecoId",
            mapOf("title" to "바꾼 ECO 제목", "items" to listOf(mapOf("entityType" to "PART", "entityId" to part.id, "fromRevisionId" to part.revisionId, "toRevisionId" to revision["revision"]["revisionId"].asText()))),
            scope.editor2,
        )
        val ecoApproval = write(scope, "POST", "/ecos/$ecoId/submit", approvers(scope.approver), scope.editor2)["lastApprovalId"].asText()
        assertThat(ecr(id)["ecoStatus"].asText()).isEqualTo("IN_REVIEW")
        decide(ecoApproval, "approve", scope.approver).expect(200)

        val after = ecr(id)
        assertThat(after["ecoStatus"].asText()).isEqualTo("RELEASED")
        listOf("status", "title", "reason", "draftRevision", "lastApprovalId", "items").forEach {
            assertThat(after[it]).describedAs(it).isEqualTo(approved[it])
        }
        assertThat(get(scope, "/ecns")["items"].filter { it["ecoId"].asText() == ecoId }).hasSize(1)
        // ECR 없이 만든 ECO는 그대로 동작하고 ecrId가 null이다.
        assertThat(get(scope, "/ecos")["items"].filter { it["id"].asText() != ecoId }.map { it["ecrId"].isNull }).isNotEmpty().containsOnly(true)
    }

    @Test
    fun `ECR-06 ECO 번호가 중복이면 연결·감사·버전이 모두 그대로다`() {
        val part = releasedPart("P-ECR-06")
        val id = approvedEcr("ECR-06", part)
        write(scope, "POST", "/ecos", mapOf("number" to "ECO-TAKEN", "title" to "직접 ECO"), scope.editor, 201)
        val before = scope.version
        val ecrBefore = ecr(id)
        val audits = get(scope, "/audit")
        val ecos = get(scope, "/ecos")

        call("POST", "${scope.path}/ecrs/$id/eco", scope.editor, before, mapOf("number" to "eco-taken")).expect(409, "DUPLICATE")

        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(ecr(id)).isEqualTo(ecrBefore)
        assertThat(get(scope, "/audit")).isEqualTo(audits)
        assertThat(get(scope, "/ecos")).isEqualTo(ecos)
    }

    @Test
    fun `ECR-07 같은 버전의 동시 연결은 한 건만 성공한다`() {
        val id = approvedEcr("ECR-07", releasedPart("P-ECR-07"))
        val expected = scope.version
        val ecosBefore = count("select count(*) from pdm_eco where scope_id = ?", scope.id)

        val responses = race(
            { call("POST", "${scope.path}/ecrs/$id/eco", scope.editor, expected, mapOf("number" to "ECO-RACE-A")) },
            { call("POST", "${scope.path}/ecrs/$id/eco", scope.editor2, expected, mapOf("number" to "ECO-RACE-B")) },
        )

        assertThat(responses.map { it.status }).containsExactlyInAnyOrder(201, 409)
        assertThat(responses.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(expected + 1)
        assertThat(count("select count(*) from pdm_eco where scope_id = ?", scope.id)).isEqualTo(ecosBefore + 1)
        assertThat(ecr(id)["ecoId"]).isEqualTo(responses.single { it.status == 201 }.json["result"]["id"])
    }

    @Test
    fun `ECR-08 결재 중인 상신자만 해제를 막고 버려진 초안은 막지 않는다`() {
        val part = releasedPart("P-ECR-08")
        val draft = write(scope, "POST", "/ecrs", mapOf("number" to "ECR-DRAFT", "title" to "초안", "reason" to "사유"), scope.editor2, 201)
        assertThat(draft["ownerId"].asText()).isEqualTo(uid(scope.editor2))
        val member = "/members/${uid(scope.editor2)}"
        write(scope, "PUT", member, mapOf("role" to "VIEWER"), scope.manager)
        write(scope, "PUT", member, mapOf("role" to "EDITOR"), scope.manager)

        val id = draft["id"].asText()
        write(scope, "PUT", "/ecrs/$id", putBody(listOf(part)), scope.editor2)
        val approvalId = write(scope, "POST", "/ecrs/$id/submit", approvers(scope.approver), scope.editor2)["lastApprovalId"].asText()
        val blocked = call("PUT", "${scope.path}$member", scope.manager, scope.version, mapOf("role" to "VIEWER")).expect(409, "REFERENCE_IN_USE")
        assertThat(blocked["violations"].map { it["code"].asText() }).containsExactly("MEMBER_HAS_DRAFTS")
        call("DELETE", "${scope.path}$member", scope.manager, scope.version).expect(409, "REFERENCE_IN_USE")
        call("DELETE", "${scope.path}/members/${uid(scope.approver)}", scope.manager, scope.version).expect(409, "REFERENCE_IN_USE")

        decide(approvalId, "reject", scope.approver, "보류").expect(200)
        write(scope, "DELETE", member, null, scope.manager)
    }

    @Test
    fun `ECR-09 범위 ECR 결재 순으로 잠그고 대상 개정은 잠그지 않는다`() {
        val part = releasedPart("P-ECR-09")
        val id = createEcr("ECR-09")["id"].asText()
        putEcr(id, listOf(part))

        lateinit var submitted: PdmReply
        val submitSql = sql.capture {
            submitted = call("POST", "${scope.path}/ecrs/$id/submit", scope.editor, scope.version, approvers(scope.approver))
        }
        submitted.expect(200)
        scope.version++
        assertLockOrder(submitSql, listOf("pdm_scope", "pdm_ecr"))

        val approvalId = submitted.json["result"]["lastApprovalId"].asText()
        val decideSql = sql.capture { decide(approvalId, "approve", scope.approver).expect(200) }
        assertLockOrder(decideSql, listOf("pdm_scope", "pdm_ecr", "core_approval_request", "core_approval_step"))
        assertThat(decideSql.statements.none { (it.isUpdate || it.isInsert) && it.touches("core_revision") }).isTrue()
    }

    @Test
    fun `ECR-10 상신부터 결정까지 같은 초안 버전을 감사 기록에서 이어 볼 수 있다`() {
        val part = releasedPart("P-ECR-10")
        val id = createEcr("ECR-10")["id"].asText()
        fun submitAndDecide(action: String, login: String, comment: String? = null) {
            putEcr(id, listOf(part), title = "$action 전에 고친 요청")
            decide(submit(id, scope.approver)["lastApprovalId"].asText(), action, login, comment).expect(200)
        }
        submitAndDecide("reject", scope.approver, "근거 부족")
        submitAndDecide("withdraw", scope.editor)
        submitAndDecide("approve", scope.approver)

        val transitions = get(scope, "/audit")["items"]
            .filter { it["subjectRef"]["entityId"].asText() == id }
            .map { Triple(it["action"].asText().removePrefix("PDM_ECR_"), it["beforeState"].asText(), it["afterState"].asText()) }
            .filter { it.first in setOf("SUBMITTED", "REJECTED", "WITHDRAWN", "APPROVED") }
        assertThat(transitions).containsExactlyInAnyOrder(
            Triple("SUBMITTED", "DRAFT draftRevision=1", "IN_REVIEW draftRevision=1"),
            Triple("REJECTED", "IN_REVIEW draftRevision=1", "DRAFT draftRevision=2"),
            Triple("SUBMITTED", "DRAFT draftRevision=2", "IN_REVIEW draftRevision=2"),
            Triple("WITHDRAWN", "IN_REVIEW draftRevision=2", "DRAFT draftRevision=3"),
            Triple("SUBMITTED", "DRAFT draftRevision=3", "IN_REVIEW draftRevision=3"),
            Triple("APPROVED", "IN_REVIEW draftRevision=3", "APPROVED draftRevision=3"),
        )
    }

    private fun assertLockOrder(captured: SqlCaptureResult, expected: List<String>) {
        val tables = listOf("pdm_scope", "pdm_ecr", "pdm_eco", "pdm_part", "core_revision", "core_approval_request", "core_approval_step")
        val locked = captured.statements.filter { it.isForUpdate }.map { statement -> tables.single { statement.touches(it) } }
        assertThat(locked).describedAs(captured.toString()).isEqualTo(expected)
    }

    private fun count(query: String, vararg args: Any): Int = requireNotNull(jdbc.queryForObject(query, Int::class.java, *args))

    private fun auditActions(subjectId: String): List<String> =
        jdbc.queryForList("select action from core_audit_log where subject_id = ?", String::class.java, subjectId)

    private fun releasedPart(number: String, target: Scope = scope): Target {
        val part = write(target, "POST", "/parts", mapOf("number" to number, "name" to "품목", "unit" to "EA"), target.editor, 201)
        return release(target, "PART", part)
    }

    private fun releasedDocument(number: String): Target =
        release(scope, "DOCUMENT", write(scope, "POST", "/documents", mapOf("number" to number, "title" to "문서"), scope.editor, 201))

    /** ECR 없이 직접 만든 ECO로 발행한다. */
    private fun release(target: Scope, type: String, created: JsonNode): Target {
        val released = Target(type, created["id"].asText(), created["latestRevisionId"].asText())
        val eco = write(target, "POST", "/ecos", mapOf("number" to "REL-${UUID.randomUUID().toString().take(8)}", "title" to "발행"), target.editor, 201)
        assertThat(eco["ecrId"].isNull).isTrue()
        val ecoId = eco["id"].asText()
        val item = mapOf("entityType" to type, "entityId" to released.id, "toRevisionId" to released.revisionId)
        write(target, "PUT", "/ecos/$ecoId", mapOf("title" to "발행", "items" to listOf(item)), target.editor)
        val approvalId = write(target, "POST", "/ecos/$ecoId/submit", approvers(target.approver), target.editor)["lastApprovalId"].asText()
        decide(approvalId, "approve", target.approver, target = target).expect(200)
        return released
    }

    private fun approvedEcr(number: String, part: Target): String {
        val id = createEcr(number)["id"].asText()
        putEcr(id, listOf(part))
        decide(submit(id, scope.approver)["lastApprovalId"].asText(), "approve", scope.approver).expect(200)
        return id
    }

    private fun createEcr(number: String): JsonNode =
        write(scope, "POST", "/ecrs", mapOf("number" to number, "title" to "변경 요청", "reason" to "강도 부족"), scope.editor, 201)

    private fun ecr(id: String): JsonNode = get(scope, "/ecrs/$id")["item"]

    private fun putBody(items: List<Target>, title: String = "변경 요청") =
        mapOf("title" to title, "reason" to "강도 부족", "items" to items.map { it.input })

    private fun putEcr(id: String, items: List<Target>, title: String = "변경 요청"): JsonNode =
        write(scope, "PUT", "/ecrs/$id", putBody(items, title), scope.editor)

    private fun approvers(vararg logins: String) = mapOf("approverIds" to logins.map { uid(it) })

    private fun submit(id: String, vararg logins: String): JsonNode =
        write(scope, "POST", "/ecrs/$id/submit", approvers(*logins), scope.editor)

    private fun decide(
        approvalId: String,
        action: String,
        login: String,
        comment: String? = null,
        version: Long? = null,
        target: Scope = scope,
    ): PdmReply {
        val body = if (comment == null) emptyMap<String, Any>() else mapOf("comment" to comment)
        val reply = call("POST", "/approvals/$approvalId/$action", login, version ?: target.version, body)
        if (reply.status == 200) target.version = reply.json["projectVersion"].asLong()
        return reply
    }
}
