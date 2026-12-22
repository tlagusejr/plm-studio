package studio.plm.it.quality

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import studio.plm.PlmStudioApplication
import studio.plm.it.quality.QualityApi.Companion.SHA_A
import studio.plm.it.quality.QualityApi.Companion.SHA_B
import studio.plm.it.quality.QualityApi.Companion.fieldNamesSet
import studio.plm.it.quality.QualityApi.Companion.isNullField

/**
 * W3 품질 흐름 통합 테스트. W2·W3 실제 빈과 전체 마이그레이션으로 실행한다(it.quality).
 *
 * 각 테스트는 고유 코드의 프로젝트를 새로 만들어 다른 테스트·W2 시드와 격리된다.
 */
@SpringBootTest(classes = [PlmStudioApplication::class])
@AutoConfigureMockMvc
@ActiveProfiles("test")
@TestPropertySource(properties = ["plm.demo-mode.enabled=true", "plm.demo-mode.seed=true"])
class QualityFlowIntegrationTest(@Autowired mvc: MockMvc) {
    private val api = QualityApi(mvc)

    /** 계획 사례: 산출물 submit 부적격 결재자 400·무변경. */
    @Test
    fun `산출물 submit 부적격 결재자는 400이고 아무것도 바뀌지 않는다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val gateId = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")
        val viewerId = users.getValue("viewer")

        val deliverable = api.createDeliverable(project.id, project.version, gateId, "요구사항서", engineerId)
        val revision = api.createRevision(project.id, deliverable.id, deliverable.version, "요구사항서_v1.pdf", SHA_A)

        // VIEWER 멤버는 활성 사용자이지만 role=APPROVER가 아니다.
        val bad = api.submitRevision(project.id, deliverable.id, revision.id, revision.version, listOf(viewerId), "engineer")
        bad.expect(400)
        val error = bad.json
        assertThat(error["code"].asText()).isEqualTo("INVALID_INPUT")
        assertThat(error["violations"].any {
            it["code"].asText() == "APPROVER_NOT_ELIGIBLE" &&
                it["field"].asText() == "approverIds" &&
                it["entityId"].asText() == viewerId
        }).isTrue()

        // 비멤버도 같은 코드로 거부한다.
        val outsider = api.submitRevision(project.id, deliverable.id, revision.id, revision.version, listOf(users.getValue("outsider")), "engineer")
        outsider.expect(400)
        assertThat(outsider.json["violations"].any { it["code"].asText() == "APPROVER_NOT_ELIGIBLE" }).isTrue()

        // 무변경: 프로젝트 버전·산출물·개정·결재 요청 모두 그대로다.
        val list = api.deliverables(project.id, "pm").json
        assertThat(list["projectVersion"].asLong()).isEqualTo(revision.version)
        val item = list["items"].single()
        assertThat(item["activeRequestId"].isNull).isTrue()
        assertThat(item["currentRevision"]["status"].asText()).isEqualTo("DRAFT")
        val history = api.revisions(project.id, deliverable.id, "pm").items
        assertThat(history).hasSize(1)
        assertThat(history.single()["status"].asText()).isEqualTo("DRAFT")
        val sent = api.get("/api/v1/approvals?box=sent", "engineer").expect(200).items
        assertThat(sent.none { it["subjectRef"]["entityId"].asText() == deliverable.id }).isTrue()

        // 같은 버전과 유효한 APPROVER로 다시 보내면 성공한다.
        val ok = api.submitRevision(project.id, deliverable.id, revision.id, revision.version, listOf(qaId), "engineer").write(200)
        assertThat(ok.result["status"].asText()).isEqualTo("PENDING")
        assertThat(ok.result["currentSeq"].asInt()).isEqualTo(1)
        assertThat(ok.version).isEqualTo(revision.version + 1)
    }

    /** 계획 사례: 다단계 반려·회수. */
    @Test
    fun `다단계 결재를 반려하면 남은 단계가 취소되고 회수는 DRAFT로 되돌린다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val gateId = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")
        val directorId = users.getValue("director")

        val deliverable = api.createDeliverable(project.id, project.version, gateId, "요구사항서", engineerId)
        val first = api.createRevision(project.id, deliverable.id, deliverable.version, "요구사항서_v1.pdf", SHA_A)
        val submitted = api.submitRevision(project.id, deliverable.id, first.id, first.version, listOf(qaId, directorId), "engineer").write(200)
        assertThat(submitted.result["steps"].toList().map { it["status"].asText() }).containsExactly("PENDING", "WAITING")

        // 1단계 승인 후에는 2단계 대기이며 산출물 리비전은 아직 승인되지 않는다.
        val afterQa = api.approve(submitted.id, submitted.version, "qa", "1차 확인").write(200)
        assertThat(afterQa.result["status"].asText()).isEqualTo("PENDING")
        assertThat(afterQa.result["currentSeq"].asInt()).isEqualTo(2)
        assertThat(api.revisions(project.id, deliverable.id, "pm").items.single()["status"].asText()).isEqualTo("IN_REVIEW")

        // 반려 사유가 공백이면 400이고 상태·버전은 그대로다.
        val blankReject = api.reject(submitted.id, afterQa.version, "director", "   ")
        blankReject.expect(400)
        assertThat(blankReject.json["code"].asText()).isEqualTo("INVALID_INPUT")
        assertThat(blankReject.json["violations"].single()["code"].asText()).isEqualTo("COMMENT_REQUIRED")
        assertThat(api.deliverables(project.id, "pm").json["projectVersion"].asLong()).isEqualTo(afterQa.version)

        val rejected = api.reject(submitted.id, afterQa.version, "director", "근거 부족").write(200)
        assertThat(rejected.result["status"].asText()).isEqualTo("REJECTED")
        assertThat(rejected.result["steps"].toList().map { it["status"].asText() }).containsExactly("APPROVED", "REJECTED")
        val afterReject = api.deliverables(project.id, "pm").json["items"].single()
        assertThat(afterReject["activeRequestId"].isNull).isTrue()
        assertThat(afterReject["currentRevision"]["status"].asText()).isEqualTo("REJECTED")
        assertThat(afterReject["currentRevision"]["revNo"].asInt()).isEqualTo(1)

        // 반려 후 새 개정 v2를 만들어 다시 상신하고, 상신자가 회수하면 DRAFT로 돌아간다.
        val second = api.createRevision(project.id, deliverable.id, rejected.version, "요구사항서_v2.pdf", SHA_B, note = "근거 보완")
        assertThat(second.result["revNo"].asInt()).isEqualTo(2)
        assertThat(second.result["status"].asText()).isEqualTo("DRAFT")
        val resubmitted = api.submitRevision(project.id, deliverable.id, second.id, second.version, listOf(qaId, directorId), "engineer").write(200)
        val withdrawn = api.withdraw(resubmitted.id, resubmitted.version, "engineer").write(200)
        assertThat(withdrawn.result["status"].asText()).isEqualTo("WITHDRAWN")
        assertThat(withdrawn.result["steps"].toList().map { it["status"].asText() }).containsOnly("CANCELLED")

        val afterWithdraw = api.deliverables(project.id, "pm").json["items"].single()
        assertThat(afterWithdraw["activeRequestId"].isNull).isTrue()
        assertThat(afterWithdraw["currentRevision"]["status"].asText()).isEqualTo("DRAFT")
        assertThat(afterWithdraw["currentRevision"]["revNo"].asInt()).isEqualTo(2)
        val history = api.revisions(project.id, deliverable.id, "pm").items
        assertThat(history.map { it["revNo"].asInt() }).containsExactly(2, 1)
        assertThat(history.map { it["status"].asText() }).containsExactly("DRAFT", "REJECTED")
    }

    /** 계획 사례: RELEASED 변경 차단. */
    @Test
    fun `RELEASED 리비전은 다시 상신하거나 바꿀 수 없고 통과한 게이트에서 변경을 막는다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val gateId = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")

        val deliverable = api.createDeliverable(project.id, project.version, gateId, "요구사항서", engineerId)
        val revision = api.createRevision(
            project.id,
            deliverable.id,
            deliverable.version,
            "요구사항서_v1.pdf",
            SHA_A,
            note = "최초 작성",
            sizeBytes = 248320L,
            mimeType = "application/pdf",
            storageKey = "plm/req-v1.pdf",
        )
        val submitted = api.submitRevision(project.id, deliverable.id, revision.id, revision.version, listOf(qaId), "engineer").write(200)
        val approved = api.approve(submitted.id, submitted.version, "qa").write(200)
        assertThat(approved.result["status"].asText()).isEqualTo("APPROVED")
        val released = api.revisions(project.id, deliverable.id, "pm").items.single()
        assertThat(released["status"].asText()).isEqualTo("APPROVED")
        assertThat(released["revNo"].asInt()).isEqualTo(1)

        // 이미 RELEASED인 리비전을 다시 상신하면 409 INVALID_TRANSITION이다.
        val resubmit = api.submitRevision(project.id, deliverable.id, revision.id, approved.version, listOf(qaId), "engineer")
        resubmit.expect(409)
        assertThat(resubmit.json["code"].asText()).isEqualTo("INVALID_TRANSITION")

        // 게이트를 상신·최종 승인해 PASSED로 만든다(필수 산출물 승인 완료, 차단 티켓 없음).
        val gateSubmitted = api.submitGate(project.id, gateId, approved.version, listOf(qaId)).write(200)
        assertThat(gateSubmitted.result["status"].asText()).isEqualTo("PENDING")
        val gateApproved = api.approve(gateSubmitted.id, gateSubmitted.version, "qa").write(200)
        assertThat(gateApproved.result["status"].asText()).isEqualTo("APPROVED")
        val plan = api.get("/api/v1/projects/${project.id}/gates", "pm").expect(200).items
            .first { it["stage"].asText() == "PLAN" }
        assertThat(plan["status"].asText()).isEqualTo("PASSED")
        assertThat(plan["baselineId"].isNull).isFalse()

        // 통과한 게이트에서는 산출물 슬롯 수정과 새 개정이 모두 막힌다.
        val patch = api.patch(
            "/api/v1/projects/${project.id}/deliverables/${deliverable.id}",
            "pm",
            mapOf("title" to "바꾼 제목"),
            gateApproved.version,
        )
        patch.expect(409)
        assertThat(patch.json["code"].asText()).isEqualTo("INVALID_TRANSITION")
        val newRevision = api.post(
            "/api/v1/projects/${project.id}/deliverables/${deliverable.id}/revisions",
            "engineer",
            mapOf("fileName" to "요구사항서_v2.pdf", "sizeBytes" to 2048L, "sha256" to SHA_B),
            gateApproved.version,
        )
        newRevision.expect(409)
        assertThat(newRevision.json["code"].asText()).isEqualTo("INVALID_TRANSITION")

        // RELEASED 리비전과 파일 메타는 한 글자도 바뀌지 않는다.
        val after = api.revisions(project.id, deliverable.id, "pm").items
        assertThat(after).hasSize(1)
        val stored = after.single()
        assertThat(stored["id"].asText()).isEqualTo(released["id"].asText()).isEqualTo(revision.id)
        assertThat(stored["revNo"].asInt()).isEqualTo(1)
        assertThat(stored["status"].asText()).isEqualTo("APPROVED")
        assertThat(stored["note"].asText()).isEqualTo("최초 작성")
        assertThat(stored["fileName"].asText()).isEqualTo("요구사항서_v1.pdf")
        assertThat(stored["sizeBytes"].asLong()).isEqualTo(248320L)
        assertThat(stored["sha256"].asText()).isEqualTo(SHA_A)
        assertThat(stored["mimeType"].asText()).isEqualTo("application/pdf")
        assertThat(stored["storageKey"].asText()).isEqualTo("plm/req-v1.pdf")
        assertThat(stored["createdBy"].asText()).isEqualTo(engineerId)
        assertThat(stored["createdAt"].asText()).isEqualTo(released["createdAt"].asText())
    }

    /** 계획 사례: 승인 후 새 개정. */
    @Test
    fun `승인 후 새 개정을 만들면 이전 리비전과 파일 메타가 그대로 남는다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val gateId = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")
        val directorId = users.getValue("director")

        val deliverable = api.createDeliverable(project.id, project.version, gateId, "요구사항서", engineerId)
        val first = api.createRevision(
            project.id,
            deliverable.id,
            deliverable.version,
            "요구사항서_v1.pdf",
            SHA_A,
            note = "최초 작성",
            sizeBytes = 248320L,
            mimeType = "application/pdf",
            storageKey = "plm/req-v1.pdf",
        )
        val submitted = api.submitRevision(project.id, deliverable.id, first.id, first.version, listOf(qaId), "engineer").write(200)
        val approved = api.approve(submitted.id, submitted.version, "qa").write(200)
        assertThat(approved.result["status"].asText()).isEqualTo("APPROVED")
        val firstBefore = api.revisions(project.id, deliverable.id, "pm").items.single()
        assertThat(firstBefore["status"].asText()).isEqualTo("APPROVED")

        val second = api.createRevision(
            project.id,
            deliverable.id,
            approved.version,
            "요구사항서_v2.pdf",
            SHA_B,
            note = "시험 조건 보완",
            sizeBytes = 251904L,
            mimeType = "text/plain",
            storageKey = "plm/req-v2.txt",
        )
        assertThat(second.result["revNo"].asInt()).isEqualTo(2)
        assertThat(second.result["status"].asText()).isEqualTo("DRAFT")
        assertThat(second.result["note"].asText()).isEqualTo("시험 조건 보완")
        assertThat(second.result["fileName"].asText()).isEqualTo("요구사항서_v2.pdf")
        assertThat(second.result["sizeBytes"].asLong()).isEqualTo(251904L)
        assertThat(second.result["sha256"].asText()).isEqualTo(SHA_B)
        assertThat(second.result["mimeType"].asText()).isEqualTo("text/plain")
        assertThat(second.result["storageKey"].asText()).isEqualTo("plm/req-v2.txt")
        assertThat(second.result["createdBy"].asText()).isEqualTo(engineerId)

        val current = api.deliverables(project.id, "pm").json["items"].single()
        assertThat(current["currentRevision"]["id"].asText()).isEqualTo(second.id)
        assertThat(current["currentRevision"]["revNo"].asInt()).isEqualTo(2)
        assertThat(current["currentRevision"]["status"].asText()).isEqualTo("DRAFT")
        assertThat(current["activeRequestId"].isNull).isTrue()

        val history = api.revisions(project.id, deliverable.id, "pm").items
        assertThat(history).hasSize(2)
        assertThat(history[0]["id"].asText()).isEqualTo(second.id)
        assertThat(history[0]["status"].asText()).isEqualTo("DRAFT")
        assertThat(history[1]).isEqualTo(firstBefore)

        // v2도 다단계 승인을 거쳐 APPROVED가 되며 v1은 계속 그대로다.
        val submitSecond = api.submitRevision(project.id, deliverable.id, second.id, second.version, listOf(qaId, directorId), "engineer").write(200)
        val afterQa = api.approve(submitSecond.id, submitSecond.version, "qa").write(200)
        assertThat(afterQa.result["status"].asText()).isEqualTo("PENDING")
        val afterDirector = api.approve(submitSecond.id, afterQa.version, "director").write(200)
        assertThat(afterDirector.result["status"].asText()).isEqualTo("APPROVED")
        val finalHistory = api.revisions(project.id, deliverable.id, "pm").items
        assertThat(finalHistory.map { it["revNo"].asInt() }).containsExactly(2, 1)
        assertThat(finalHistory.map { it["status"].asText() }).containsExactly("APPROVED", "APPROVED")
        assertThat(finalHistory[1]).isEqualTo(firstBefore)
    }

    /** 계획 사례: 티켓 권한. */
    @Test
    fun `티켓은 역할과 담당자에 따라 등록 수정이 제한되고 상태 전이를 지킨다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val gateId = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")
        val viewerId = users.getValue("viewer")

        // MEMBER는 자신 담당·blocking=false 이슈만 등록한다.
        val own = api.createTicket(
            project.id,
            project.version,
            mapOf(
                "kind" to "ISSUE", "title" to "모터 발열", "description" to "연속 운전 시 90도 초과",
                "ownerId" to engineerId, "gateId" to gateId, "severity" to "HIGH", "blocking" to false, "dueDate" to "2027-01-05",
            ),
            "engineer",
        ).write(201)
        assertThat(own.result["status"].asText()).isEqualTo("OPEN")
        assertThat(own.result["kind"].asText()).isEqualTo("ISSUE")
        assertThat(own.result.isNullField("probability")).isTrue()
        assertThat(own.result.isNullField("impact")).isTrue()
        assertThat(own.result.isNullField("score")).isTrue()
        assertThat(own.result["ownerId"].asText()).isEqualTo(engineerId)

        listOf(
            mapOf(
                "kind" to "ISSUE", "title" to "차단", "ownerId" to engineerId, "gateId" to gateId,
                "severity" to "HIGH", "blocking" to true, "dueDate" to "2027-01-05",
            ),
            mapOf(
                "kind" to "ISSUE", "title" to "남의 티켓", "ownerId" to qaId, "gateId" to gateId,
                "severity" to "HIGH", "blocking" to false, "dueDate" to "2027-01-05",
            ),
        ).forEach { body ->
            val denied = api.createTicket(project.id, own.version, body, "engineer")
            denied.expect(403)
            assertThat(denied.json["code"].asText()).isEqualTo("FORBIDDEN")
        }
        listOf("qa", "viewer").forEach { login ->
            val denied = api.createTicket(
                project.id,
                own.version,
                mapOf(
                    "kind" to "ISSUE", "title" to "권한 없음", "ownerId" to users.getValue(login), "gateId" to gateId,
                    "severity" to "LOW", "blocking" to false, "dueDate" to "2027-01-05",
                ),
                login,
            )
            denied.expect(403)
        }
        assertThat(api.tickets(project.id, login = "pm").json["projectVersion"].asLong()).isEqualTo(own.version)

        // PM은 차단 이슈와 4×3 리스크를 등록한다.
        val blocking = api.createTicket(
            project.id,
            own.version,
            mapOf(
                "kind" to "ISSUE", "title" to "모터 발열 상세", "description" to "차단 사유",
                "ownerId" to engineerId, "gateId" to gateId, "severity" to "HIGH", "blocking" to true, "dueDate" to "2027-01-06",
            ),
            "pm",
        ).write(201)
        assertThat(blocking.result["blocking"].asBoolean()).isTrue()
        val risk = api.createTicket(
            project.id,
            blocking.version,
            mapOf(
                "kind" to "RISK", "title" to "모터 공급 지연", "ownerId" to qaId, "gateId" to gateId,
                "severity" to "MEDIUM", "blocking" to false, "dueDate" to "2027-01-10", "probability" to 4, "impact" to 3,
            ),
            "pm",
        ).write(201)
        assertThat(risk.result["score"].asInt()).isEqualTo(12)
        assertThat(risk.result["probability"].asInt()).isEqualTo(4)
        assertThat(risk.result["impact"].asInt()).isEqualTo(3)

        // 다른 멤버 담당 티켓은 수정할 수 없다.
        api.updateTicket(project.id, risk.id, risk.version, mapOf("status" to "RESOLVED"), "engineer").expect(403)

        // 본인 담당 티켓의 내용·상태는 바꾸되 담당자·blocking 변경은 403이다.
        val inProgress = api.updateTicket(
            project.id,
            blocking.id,
            risk.version,
            mapOf("title" to "모터 발열 상세", "status" to "IN_PROGRESS"),
            "engineer",
        ).write(200)
        assertThat(inProgress.result["status"].asText()).isEqualTo("IN_PROGRESS")
        listOf(mapOf("blocking" to false), mapOf("ownerId" to qaId)).forEach { body ->
            val denied = api.updateTicket(project.id, blocking.id, inProgress.version, body, "engineer")
            denied.expect(403)
        }

        // 상태 전이: IN_PROGRESS→RESOLVED→OPEN 허용, OPEN→CLOSED 금지, CLOSED는 종단이다.
        val resolved = api.updateTicket(project.id, blocking.id, inProgress.version, mapOf("status" to "RESOLVED"), "engineer").write(200)
        val reopened = api.updateTicket(project.id, blocking.id, resolved.version, mapOf("status" to "OPEN"), "engineer").write(200)
        assertThat(reopened.result["status"].asText()).isEqualTo("OPEN")
        val invalid = api.updateTicket(project.id, blocking.id, reopened.version, mapOf("status" to "CLOSED"), "engineer")
        invalid.expect(409)
        assertThat(invalid.json["code"].asText()).isEqualTo("INVALID_TRANSITION")
        assertThat(api.tickets(project.id, login = "pm").json["projectVersion"].asLong()).isEqualTo(reopened.version)

        val again = api.updateTicket(project.id, blocking.id, reopened.version, mapOf("status" to "IN_PROGRESS"), "engineer").write(200)
        val resolvedAgain = api.updateTicket(project.id, blocking.id, again.version, mapOf("status" to "RESOLVED"), "engineer").write(200)
        val closed = api.updateTicket(project.id, blocking.id, resolvedAgain.version, mapOf("status" to "CLOSED"), "engineer").write(200)
        assertThat(closed.result["status"].asText()).isEqualTo("CLOSED")
        val afterClosed = api.updateTicket(project.id, blocking.id, closed.version, mapOf("status" to "OPEN"), "pm")
        afterClosed.expect(409)
        assertThat(afterClosed.json["code"].asText()).isEqualTo("INVALID_TRANSITION")

        // PM은 담당자·차단 여부를 바꿀 수 있다.
        val transferred = api.updateTicket(
            project.id,
            risk.id,
            closed.version,
            mapOf("ownerId" to engineerId, "blocking" to true),
            "pm",
        ).write(200)
        assertThat(transferred.result["ownerId"].asText()).isEqualTo(engineerId)
        assertThat(transferred.result["blocking"].asBoolean()).isTrue()

        val riskOnly = api.tickets(project.id, "kind=RISK", "viewer").json
        assertThat(riskOnly["projectVersion"].asLong()).isEqualTo(transferred.version)
        assertThat(riskOnly["items"].toList().map { it["id"].asText() }).containsExactly(risk.id)
    }

    /** 계획 사례: PMS 응답 호환성. */
    @Test
    fun `기존 PMS 응답 모양을 유지하고 게이트 조회에 산출물 근거를 제공한다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val gateId = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")

        // 빈 목록 응답은 projectVersion과 items를 함께 준다.
        val emptyDeliverables = api.deliverables(project.id, "viewer").json
        assertThat(emptyDeliverables["projectVersion"].asLong()).isEqualTo(project.version)
        assertThat(emptyDeliverables["items"].toList()).isEmpty()
        val emptyTickets = api.tickets(project.id, login = "viewer").json
        assertThat(emptyTickets["projectVersion"].asLong()).isEqualTo(project.version)
        assertThat(emptyTickets["items"].toList()).isEmpty()

        // 산출물 슬롯 응답 필드가 계약과 정확히 같다.
        val deliverableEnvelope = api.post(
            "/api/v1/projects/${project.id}/deliverables",
            "pm",
            mapOf("gateId" to gateId, "title" to "요구사항서", "ownerId" to engineerId, "required" to true),
            project.version,
        ).expect(201).json
        val deliverable = deliverableEnvelope["result"]
        assertThat(deliverableEnvelope["projectId"].asText()).isEqualTo(project.id)
        assertThat(deliverableEnvelope["projectVersion"].asLong()).isEqualTo(project.version + 1)
        assertThat(deliverable.fieldNamesSet()).containsExactlyInAnyOrder(
            "id", "gateId", "title", "ownerId", "required", "currentRevision", "activeRequestId",
        )
        assertThat(deliverable["gateId"].asText()).isEqualTo(gateId)
        assertThat(deliverable["title"].asText()).isEqualTo("요구사항서")
        assertThat(deliverable["ownerId"].asText()).isEqualTo(engineerId)
        assertThat(deliverable["required"].asBoolean()).isTrue()
        assertThat(deliverable["currentRevision"].isNull).isTrue()
        assertThat(deliverable["activeRequestId"].isNull).isTrue()
        val deliverableId = deliverable["id"].asText()
        val afterDeliverable = deliverableEnvelope["projectVersion"].asLong()

        // 필수 산출물 슬롯이 생겼지만 승인 전이므로 게이트 통과 불가다.
        val beforeRevision = api.get("/api/v1/projects/${project.id}/gates/$gateId/check", "pm").expect(200).json
        assertThat(beforeRevision["projectVersion"].asLong()).isEqualTo(afterDeliverable)
        assertThat(beforeRevision["eligible"].asBoolean()).isFalse()

        // 개정 응답의 revNo는 라벨의 정수부이고 파일 메타·부록 A 슬롯을 모두 포함한다.
        val revisionEnvelope = api.post(
            "/api/v1/projects/${project.id}/deliverables/$deliverableId/revisions",
            "engineer",
            mapOf("fileName" to "요구사항서_v1.pdf", "sizeBytes" to 248320L, "sha256" to SHA_A),
            afterDeliverable,
        ).expect(201).json
        val revision = revisionEnvelope["result"]
        assertThat(revision.fieldNamesSet()).containsExactlyInAnyOrder(
            "id", "revNo", "status", "note", "fileName", "sizeBytes", "sha256", "mimeType", "storageKey", "createdBy", "createdAt",
        )
        assertThat(revision["revNo"].asInt()).isEqualTo(1)
        assertThat(revision["status"].asText()).isEqualTo("DRAFT")
        assertThat(revision["note"].isNull).isTrue()
        assertThat(revision["fileName"].asText()).isEqualTo("요구사항서_v1.pdf")
        assertThat(revision["sizeBytes"].asLong()).isEqualTo(248320L)
        assertThat(revision["sha256"].asText()).isEqualTo(SHA_A)
        assertThat(revision["mimeType"].isNull).isTrue()
        assertThat(revision["storageKey"].isNull).isTrue()
        assertThat(revision["createdBy"].asText()).isEqualTo(engineerId)
        assertThat(revision["createdAt"].asText()).isNotBlank()
        val revisionId = revision["id"].asText()
        val afterRevision = revisionEnvelope["projectVersion"].asLong()

        val list = api.deliverables(project.id, "viewer").json
        assertThat(list["projectVersion"].asLong()).isEqualTo(afterRevision)
        val listedDeliverable = list["items"].single()
        assertThat(listedDeliverable["currentRevision"]).isEqualTo(revision)
        assertThat(listedDeliverable.fieldNamesSet()).containsExactlyInAnyOrder(
            "id", "gateId", "title", "ownerId", "required", "currentRevision", "activeRequestId",
        )
        val history = api.revisions(project.id, deliverableId, "viewer").json
        assertThat(history["projectVersion"].asLong()).isEqualTo(afterRevision)
        assertThat(history["items"].toList()).containsExactly(revision)

        // 상신 응답은 공통 ApprovalResponse 모양이며 상태는 IN_REVIEW로 매핑된다.
        val submitEnvelope = api.submitRevision(project.id, deliverableId, revisionId, afterRevision, listOf(qaId), "engineer").expect(200).json
        val approval = submitEnvelope["result"]
        assertThat(approval.fieldNamesSet()).containsExactlyInAnyOrder(
            "id", "projectId", "projectVersion", "subjectRef", "subjectTitle", "requesterId", "status", "currentSeq", "submittedAt", "steps",
        )
        assertThat(approval.fieldNamesSet()).doesNotContain("completedAt")
        assertThat(approval["projectId"].asText()).isEqualTo(project.id)
        assertThat(approval["projectVersion"].asLong()).isEqualTo(submitEnvelope["projectVersion"].asLong())
        assertThat(approval["subjectRef"].fieldNamesSet()).containsExactlyInAnyOrder("module", "entityType", "entityId", "revisionId")
        assertThat(approval["subjectRef"]["module"].asText()).isEqualTo("PMS")
        assertThat(approval["subjectRef"]["entityType"].asText()).isEqualTo("DELIVERABLE")
        assertThat(approval["subjectRef"]["entityId"].asText()).isEqualTo(deliverableId)
        assertThat(approval["subjectRef"]["revisionId"].asText()).isEqualTo(revisionId)
        assertThat(approval["subjectTitle"].asText()).isEqualTo("요구사항서 v1")
        assertThat(approval["requesterId"].asText()).isEqualTo(engineerId)
        assertThat(approval["status"].asText()).isEqualTo("PENDING")
        assertThat(approval["currentSeq"].asInt()).isEqualTo(1)
        assertThat(approval["submittedAt"].asText()).isNotBlank()
        val step = approval["steps"].single()
        assertThat(step.fieldNamesSet()).containsExactlyInAnyOrder("seq", "approverId", "status", "comment", "decidedAt")
        assertThat(step["seq"].asInt()).isEqualTo(1)
        assertThat(step["approverId"].asText()).isEqualTo(qaId)
        assertThat(step["status"].asText()).isEqualTo("PENDING")
        assertThat(step["comment"].isNull).isTrue()
        assertThat(step["decidedAt"].isNull).isTrue()
        val approvalId = approval["id"].asText()
        val afterSubmit = submitEnvelope["projectVersion"].asLong()

        val inReview = api.deliverables(project.id, "viewer").json["items"].single()
        assertThat(inReview["currentRevision"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(inReview["activeRequestId"].asText()).isEqualTo(approvalId)
        val pendingCheck = api.get("/api/v1/projects/${project.id}/gates/$gateId/check", "pm").expect(200).json
        assertThat(pendingCheck["eligible"].asBoolean()).isFalse()

        // 최종 승인 후 APPROVED로 매핑되고 결재 대기가 사라져 게이트가 열린다.
        val approvedEnvelope = api.approve(approvalId, afterSubmit, "qa").expect(200).json
        assertThat(approvedEnvelope["result"]["status"].asText()).isEqualTo("APPROVED")
        assertThat(approvedEnvelope["result"]["projectVersion"].asLong()).isEqualTo(approvedEnvelope["projectVersion"].asLong())
        val afterApproval = approvedEnvelope["projectVersion"].asLong()
        val approved = api.deliverables(project.id, "viewer").json["items"].single()
        assertThat(approved["currentRevision"]["status"].asText()).isEqualTo("APPROVED")
        assertThat(approved["activeRequestId"].isNull).isTrue()
        val readyCheck = api.get("/api/v1/projects/${project.id}/gates/$gateId/check", "pm").expect(200).json
        assertThat(readyCheck["projectVersion"].asLong()).isEqualTo(afterApproval)
        assertThat(readyCheck["eligible"].asBoolean()).isTrue()
        assertThat(readyCheck["violations"].toList()).isEmpty()

        // 티켓 응답은 score를 포함한 계약 필드를 모두 갖고 ISSUE는 null, RISK는 곱이다.
        val issueEnvelope = api.createTicket(
            project.id,
            afterApproval,
            mapOf(
                "kind" to "ISSUE", "title" to "모터 발열", "description" to "설명", "ownerId" to engineerId,
                "gateId" to gateId, "severity" to "HIGH", "blocking" to false, "dueDate" to "2027-01-05",
            ),
            "pm",
        ).expect(201).json
        val issue = issueEnvelope["result"]
        assertThat(issue.fieldNamesSet()).containsExactlyInAnyOrder(
            "id", "kind", "gateId", "title", "description", "ownerId", "severity", "blocking",
            "dueDate", "probability", "impact", "score", "status",
        )
        assertThat(issue["kind"].asText()).isEqualTo("ISSUE")
        assertThat(issue["title"].asText()).isEqualTo("모터 발열")
        assertThat(issue["description"].asText()).isEqualTo("설명")
        assertThat(issue["severity"].asText()).isEqualTo("HIGH")
        assertThat(issue["blocking"].asBoolean()).isFalse()
        assertThat(issue["dueDate"].asText()).isEqualTo("2027-01-05")
        assertThat(issue["probability"].isNull).isTrue()
        assertThat(issue["impact"].isNull).isTrue()
        assertThat(issue["score"].isNull).isTrue()
        assertThat(issue["status"].asText()).isEqualTo("OPEN")
        val afterIssue = issueEnvelope["projectVersion"].asLong()

        val riskEnvelope = api.createTicket(
            project.id,
            afterIssue,
            mapOf(
                "kind" to "RISK", "title" to "모터 공급 지연", "ownerId" to engineerId, "gateId" to gateId,
                "severity" to "MEDIUM", "blocking" to false, "dueDate" to "2027-01-10", "probability" to 4, "impact" to 3,
            ),
            "pm",
        ).expect(201).json
        val risk = riskEnvelope["result"]
        assertThat(risk["kind"].asText()).isEqualTo("RISK")
        assertThat(risk.isNullField("description")).isTrue()
        assertThat(risk["probability"].asInt()).isEqualTo(4)
        assertThat(risk["impact"].asInt()).isEqualTo(3)
        assertThat(risk["score"].asInt()).isEqualTo(12)
        assertThat(risk["status"].asText()).isEqualTo("OPEN")
        val afterRisk = riskEnvelope["projectVersion"].asLong()

        val riskList = api.tickets(project.id, "kind=RISK", "viewer").json
        assertThat(riskList["projectVersion"].asLong()).isEqualTo(afterRisk)
        assertThat(riskList["items"].toList().map { it["id"].asText() }).containsExactly(risk["id"].asText())
        val badFilter = api.get("/api/v1/projects/${project.id}/tickets?kind=BAD", "viewer")
        badFilter.expect(400)
        assertThat(badFilter.json["code"].asText()).isEqualTo("INVALID_INPUT")
    }

    /** F-W3-1: MEMBER는 담당 티켓의 연결 게이트를 바꿀 수 없다. */
    @Test
    fun `MEMBER는 담당 티켓의 연결 게이트를 바꿀 수 없다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val planGate = project.gates.getValue("PLAN")
        val designGate = project.gates.getValue("DESIGN")
        val engineerId = users.getValue("engineer")
        val ticket = api.createTicket(
            project.id,
            project.version,
            mapOf(
                "kind" to "ISSUE", "title" to "모터 발열", "ownerId" to engineerId, "gateId" to planGate,
                "severity" to "HIGH", "blocking" to false, "dueDate" to "2027-01-05",
            ),
            "engineer",
        ).write(201)

        val moved = api.updateTicket(project.id, ticket.id, ticket.version, mapOf("gateId" to designGate), "engineer")
        moved.expect(403)
        assertThat(moved.json["code"].asText()).isEqualTo("FORBIDDEN")
        val unlinked = api.updateTicket(project.id, ticket.id, ticket.version, mapOf<String, Any?>("gateId" to null), "engineer")
        unlinked.expect(403)

        val stored = api.tickets(project.id, login = "pm").json
        assertThat(stored["projectVersion"].asLong()).isEqualTo(ticket.version)
        assertThat(stored["items"].single()["gateId"].asText()).isEqualTo(planGate)
    }

    /** F-W3-2: nullable dueDate는 생략/null 생성과 null 비우기·생략 유지를 구분한다. */
    @Test
    fun `티켓 dueDate는 생략 시 null이고 PATCH null은 비우며 생략은 유지한다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val planGate = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val first = api.createTicket(
            project.id,
            project.version,
            mapOf(
                "kind" to "ISSUE", "title" to "기한 없음", "ownerId" to engineerId, "gateId" to planGate,
                "severity" to "LOW", "blocking" to false,
            ),
            "pm",
        ).write(201)
        assertThat(first.result.isNullField("dueDate")).isTrue()
        val listed = api.tickets(project.id, login = "pm").json
        assertThat(listed["projectVersion"].asLong()).isEqualTo(first.version)
        assertThat(listed["items"].single()["dueDate"].isNull).isTrue()

        val second = api.createTicket(
            project.id,
            first.version,
            mapOf(
                "kind" to "ISSUE", "title" to "명시적 null", "ownerId" to engineerId, "gateId" to planGate,
                "severity" to "LOW", "blocking" to false, "dueDate" to null,
            ),
            "pm",
        ).write(201)
        assertThat(second.result.isNullField("dueDate")).isTrue()

        val setDue = api.updateTicket(project.id, first.id, second.version, mapOf("dueDate" to "2027-02-01"), "pm").write(200)
        assertThat(setDue.result["dueDate"].asText()).isEqualTo("2027-02-01")
        val kept = api.updateTicket(project.id, first.id, setDue.version, mapOf("title" to "기한 유지"), "pm").write(200)
        assertThat(kept.result["dueDate"].asText()).isEqualTo("2027-02-01")
        val cleared = api.updateTicket(project.id, first.id, kept.version, mapOf<String, Any?>("dueDate" to null), "pm").write(200)
        assertThat(cleared.result.isNullField("dueDate")).isTrue()
        val afterClear = api.tickets(project.id, login = "pm").json["items"].toList().first { it["id"].asText() == first.id }
        assertThat(afterClear["dueDate"].isNull).isTrue()
    }

    /** F-W3-3: 최신 If-Match에서 404/403이 상태 전이(409)보다 먼저다. stale 버전 순서는 :pms:test Fake로 검증한다. */
    @Test
    fun `쓰기 권한과 하위 소속 확인이 상태 전이보다 먼저다`() {
        val users = api.demoUsers()
        val engineerId = users.getValue("engineer")
        val projectA = api.createProject(users)
        val planA = projectA.gates.getValue("PLAN")
        val deliverableA = api.createDeliverable(projectA.id, projectA.version, planA, "요구사항서", engineerId)
        val versionA = deliverableA.version

        val viewerPatch = api.patch(
            "/api/v1/projects/${projectA.id}/deliverables/${deliverableA.id}",
            "viewer",
            mapOf("title" to "권한 없음"),
            versionA,
        )
        viewerPatch.expect(403)
        assertThat(viewerPatch.json["code"].asText()).isEqualTo("FORBIDDEN")

        val projectB = api.createProject(users)
        val planB = projectB.gates.getValue("PLAN")
        val deliverableB = api.createDeliverable(projectB.id, projectB.version, planB, "타 프로젝트 산출물", engineerId)
        val ticketB = api.createTicket(
            projectB.id,
            deliverableB.version,
            mapOf(
                "kind" to "ISSUE", "title" to "타 프로젝트 티켓", "ownerId" to engineerId, "gateId" to planB,
                "severity" to "LOW", "blocking" to false, "dueDate" to "2027-01-05",
            ),
            "pm",
        ).write(201)

        val foreignDeliverable = api.patch(
            "/api/v1/projects/${projectA.id}/deliverables/${deliverableB.id}",
            "pm",
            mapOf("title" to "x"),
            versionA,
        )
        foreignDeliverable.expect(404)
        assertThat(foreignDeliverable.json["code"].asText()).isEqualTo("NOT_FOUND")
        val foreignTicket = api.updateTicket(projectA.id, ticketB.id, versionA, mapOf("title" to "x"), "pm")
        foreignTicket.expect(404)
        assertThat(foreignTicket.json["code"].asText()).isEqualTo("NOT_FOUND")

        // CANCELLED 프로젝트에서 VIEWER 쓰기는 409 INVALID_TRANSITION이 아니라 403 FORBIDDEN이다.
        val projectC = api.createProject(users)
        val planC = projectC.gates.getValue("PLAN")
        val deliverableC = api.createDeliverable(projectC.id, projectC.version, planC, "취소 대상", engineerId)
        val cancelled = api.post(
            "/api/v1/projects/${projectC.id}/cancel",
            "pm",
            mapOf("reason" to "검증 취소"),
            deliverableC.version,
        ).expect(200).json
        val cancelledVersion = cancelled["projectVersion"].asLong()
        assertThat(cancelled["result"]["status"].asText()).isEqualTo("CANCELLED")

        val viewerOnCancelled = api.patch(
            "/api/v1/projects/${projectC.id}/deliverables/${deliverableC.id}",
            "viewer",
            mapOf("title" to "권한 없음"),
            cancelledVersion,
        )
        viewerOnCancelled.expect(403)
        assertThat(viewerOnCancelled.json["code"].asText()).isEqualTo("FORBIDDEN")
        val viewerTicketOnCancelled = api.createTicket(
            projectC.id,
            cancelledVersion,
            mapOf(
                "kind" to "ISSUE", "title" to "권한 없음", "ownerId" to users.getValue("viewer"), "gateId" to planC,
                "severity" to "LOW", "blocking" to false, "dueDate" to "2027-01-05",
            ),
            "viewer",
        )
        viewerTicketOnCancelled.expect(403)
        assertThat(viewerTicketOnCancelled.json["code"].asText()).isEqualTo("FORBIDDEN")
        val pmOnCancelled = api.patch(
            "/api/v1/projects/${projectC.id}/deliverables/${deliverableC.id}",
            "pm",
            mapOf("title" to "종료 프로젝트"),
            cancelledVersion,
        )
        pmOnCancelled.expect(409)
        assertThat(pmOnCancelled.json["code"].asText()).isEqualTo("INVALID_TRANSITION")
    }

    /** F-W3-4: RESOLVED 재오픈 시 최종 담당자 멤버십과 통과 게이트를 다시 검증한다. */
    @Test
    fun `RESOLVED 티켓 재오픈은 탈퇴 담당자와 통과 게이트에서 차단된다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val planGate = project.gates.getValue("PLAN")
        val pmId = users.getValue("pm")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")

        val ticket = api.createTicket(
            project.id,
            project.version,
            mapOf(
                "kind" to "ISSUE", "title" to "모터 발열", "description" to "차단 이슈",
                "ownerId" to engineerId, "gateId" to planGate, "severity" to "HIGH", "blocking" to true, "dueDate" to "2027-01-05",
            ),
            "pm",
        ).write(201)
        var version = ticket.version
        version = api.updateTicket(project.id, ticket.id, version, mapOf("status" to "RESOLVED"), "engineer").write(200).version

        // RESOLVED라 미해결 담당 참조가 없으므로 담당자를 멤버에서 해제할 수 있다.
        val removed = api.delete("/api/v1/projects/${project.id}/members/$engineerId", "pm", version)
        removed.expect(200)
        version = removed.json["projectVersion"].asLong()

        val denied = api.updateTicket(project.id, ticket.id, version, mapOf("status" to "OPEN"), "pm")
        denied.expect(400)
        assertThat(denied.json["code"].asText()).isEqualTo("INVALID_INPUT")
        assertThat(api.tickets(project.id, login = "pm").json["projectVersion"].asLong()).isEqualTo(version)
        val stillResolved = api.tickets(project.id, login = "pm").items.single { it["id"].asText() == ticket.id }
        assertThat(stillResolved["status"].asText()).isEqualTo("RESOLVED")

        // 같은 PATCH에서 활성 멤버로 재배정하면 재오픈할 수 있다.
        val reassigned = api.updateTicket(project.id, ticket.id, version, mapOf("status" to "OPEN", "ownerId" to qaId), "pm").write(200)
        version = reassigned.version
        assertThat(reassigned.result["status"].asText()).isEqualTo("OPEN")
        assertThat(reassigned.result["ownerId"].asText()).isEqualTo(qaId)

        // 게이트 통과를 위해 차단 이슈를 해결하고 필수 산출물을 승인한다.
        version = api.updateTicket(project.id, ticket.id, version, mapOf("status" to "RESOLVED"), "pm").write(200).version
        val deliverable = api.createDeliverable(project.id, version, planGate, "요구사항서", pmId)
        version = deliverable.version
        val revision = api.createRevision(project.id, deliverable.id, version, "요구사항서_v1.pdf", SHA_A, login = "pm")
        version = revision.version
        val submitted = api.submitRevision(project.id, deliverable.id, revision.id, version, listOf(qaId), "pm").write(200)
        version = submitted.version
        version = api.approve(submitted.id, version, "qa").write(200).version
        val gateSubmitted = api.submitGate(project.id, planGate, version, listOf(qaId)).write(200)
        version = gateSubmitted.version
        version = api.approve(gateSubmitted.id, version, "qa").write(200).version
        val plan = api.get("/api/v1/projects/${project.id}/gates", "pm").expect(200).items
            .first { it["stage"].asText() == "PLAN" }
        assertThat(plan["status"].asText()).isEqualTo("PASSED")

        // PASSED 게이트에 연결된 RESOLVED 티켓은 상태만 재오픈할 수 없다.
        val reopenBlocked = api.updateTicket(project.id, ticket.id, version, mapOf("status" to "OPEN"), "pm")
        reopenBlocked.expect(409)
        assertThat(reopenBlocked.json["code"].asText()).isEqualTo("INVALID_TRANSITION")
        val stillBlocked = api.tickets(project.id, login = "pm").items.single { it["id"].asText() == ticket.id }
        assertThat(stillBlocked["status"].asText()).isEqualTo("RESOLVED")

        // 같은 PATCH에서 gateId를 비우면 PM 권한으로 재오픈할 수 있다.
        val reopened = api.updateTicket(project.id, ticket.id, version, mapOf("status" to "OPEN", "gateId" to null), "pm").write(200)
        assertThat(reopened.result["status"].asText()).isEqualTo("OPEN")
        assertThat(reopened.result["gateId"].isNull).isTrue()
    }

    /** F-W3-5: 결재 중인 리비전 재상신은 INVALID_TRANSITION이 아니라 APPROVAL_PENDING이다. */
    @Test
    fun `결재 중인 리비전을 다시 상신하면 APPROVAL_PENDING이다`() {
        val users = api.demoUsers()
        val project = api.createProject(users)
        val planGate = project.gates.getValue("PLAN")
        val engineerId = users.getValue("engineer")
        val qaId = users.getValue("qa")

        val deliverable = api.createDeliverable(project.id, project.version, planGate, "요구사항서", engineerId)
        val revision = api.createRevision(project.id, deliverable.id, deliverable.version, "요구사항서_v1.pdf", SHA_A)
        val submitted = api.submitRevision(
            project.id,
            deliverable.id,
            revision.id,
            revision.version,
            listOf(qaId),
            "engineer",
        ).write(200)

        val resubmit = api.submitRevision(project.id, deliverable.id, revision.id, submitted.version, listOf(qaId), "engineer")
        resubmit.expect(409)
        assertThat(resubmit.json["code"].asText()).isEqualTo("APPROVAL_PENDING")

        val list = api.deliverables(project.id, "pm").json
        assertThat(list["projectVersion"].asLong()).isEqualTo(submitted.version)
        val item = list["items"].single()
        assertThat(item["activeRequestId"].asText()).isEqualTo(submitted.id)
        assertThat(item["currentRevision"]["status"].asText()).isEqualTo("IN_REVIEW")
        val history = api.revisions(project.id, deliverable.id, "pm").items
        assertThat(history).hasSize(1)
        assertThat(history.single()["status"].asText()).isEqualTo("IN_REVIEW")
        val sent = api.get("/api/v1/approvals?box=sent", "engineer").expect(200).items
        assertThat(sent.count { it["subjectRef"]["entityId"].asText() == deliverable.id }).isEqualTo(1)
    }

    /** CDX-R2-04: PATCH의 타 프로젝트 gateId는 404, 유효한 gateId의 오래된 If-Match는 409 STALE_VERSION이다. */
    @Test
    fun `티켓 PATCH의 타 프로젝트 gateId는 404이고 유효한 gateId의 오래된 If-Match는 STALE_VERSION이다`() {
        val users = api.demoUsers()
        val engineerId = users.getValue("engineer")
        val projectA = api.createProject(users)
        val planA = projectA.gates.getValue("PLAN")
        val projectB = api.createProject(users)
        val planB = projectB.gates.getValue("PLAN")

        val ticket = api.createTicket(
            projectA.id,
            projectA.version,
            mapOf(
                "kind" to "ISSUE", "title" to "게이트 이동 검증", "ownerId" to engineerId, "gateId" to planA,
                "severity" to "HIGH", "blocking" to false, "dueDate" to "2027-01-05",
            ),
            "pm",
        ).write(201)
        val stale = ticket.version + 10

        // 타 프로젝트 gateId는 authorize 안에서 티켓 조회 직후 404로 거부된다.
        val foreignGate = api.updateTicket(projectA.id, ticket.id, stale, mapOf("gateId" to planB), "pm")
        foreignGate.expect(404)
        assertThat(foreignGate.json["code"].asText()).isEqualTo("NOT_FOUND")

        // 이 프로젝트의 유효한 gateId면 소속 검증을 통과하고 버전 비교에서 409 STALE_VERSION이 난다.
        val staleVersion = api.updateTicket(projectA.id, ticket.id, stale, mapOf("gateId" to planA), "pm")
        staleVersion.expect(409)
        assertThat(staleVersion.json["code"].asText()).isEqualTo("STALE_VERSION")

        // 실패한 요청은 티켓 상태와 프로젝트 버전을 바꾸지 않는다.
        val stored = api.tickets(projectA.id, login = "pm").json
        assertThat(stored["projectVersion"].asLong()).isEqualTo(ticket.version)
        assertThat(stored["items"].single()["gateId"].asText()).isEqualTo(planA)
    }
}
