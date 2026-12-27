package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.SystemRole
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import java.util.UUID

/** 게이트 예정일 변경과, 그 예정일에 걸리는 프로젝트 기간 변경. 기본 프로젝트는 2027년 한 해다. */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class GateDueDateHttpTest : ProjectFixture() {
    private fun url(seq: Int) = "$path/gates/${gates()[seq - 1]["id"].asText()}"
    private fun due(date: String?) = mapOf("dueDate" to date)
    private fun dueDates() = gates().map { it["dueDate"].asText() }

    /** [block]의 거절된 요청이 게이트, 버전, 감사를 바꾸지 않았는지 확인한다. */
    private fun unchanged(block: () -> Unit) {
        val before = get("$path/gates") to get("$path/audit")
        block()
        assertThat(get("$path/gates") to get("$path/audit")).isEqualTo(before)
    }

    @Test
    fun `출시 게이트의 예정일을 옮기면 종료일을 앞당길 수 있다`() = moveGateThenShrink()

    @Test
    fun `첫 게이트의 예정일을 옮기면 시작일을 미룰 수 있다`() {
        val later = mapOf("startDate" to "2027-05-01")
        assertThat(call("PATCH", path, body = later).expect(409)["code"].asText()).isEqualTo("PERIOD_CONFLICT")
        write(url(1), due("2027-05-01"), 200, "PATCH")
        assertThat(write(path, later, 200, "PATCH")["startDate"].asText()).isEqualTo("2027-05-01")
    }

    @Test
    fun `예정일만 바뀌고 버전이 1 오르며 이전 값과 새 값이 감사에 남는다`() {
        val before = gates()
        val capture = sql.capture { write(url(3), due("2027-10-15"), 200, "PATCH") }

        val after = gates()
        assertThat(after.map { it["dueDate"].asText() }).isEqualTo(before.map { it["dueDate"].asText() }.toMutableList().also { it[2] = "2027-10-15" })
        assertThat(after.map { it["status"] to it["violations"] }).isEqualTo(before.map { it["status"] to it["violations"] })
        assertThat(get(path)["projectVersion"].asLong()).isEqualTo(version)
        val record = get("$path/audit")["items"].single { it["action"].asText() == "GATE_DUE_DATE_CHANGED" }
        assertThat(record["subjectRef"]["entityId"]).isEqualTo(before[2]["id"])
        assertThat(record["actorId"].asText()).isEqualTo(uid(pm))
        assertThat(record["beforeState"].asText()).isEqualTo("dueDate=${before[2]["dueDate"].asText()}")
        assertThat(record["afterState"].asText()).isEqualTo("dueDate=2027-10-15")
        val writing = capture.transactions().single { tx -> tx.any { it.isUpdate } }
        assertThat(writing.first().isForUpdate && writing.first().touches("pms_project")).isTrue()
        assertThat(writing.count { it.isUpdate && it.touches("pms_project") }).isEqualTo(1)
    }

    @Test
    fun `프로젝트 기간의 첫날과 마지막 날까지 되고 벗어나면 400이다`() {
        unchanged {
            for (date in listOf("2026-12-31", "2028-01-01")) {
                val error = call("PATCH", url(2), body = due(date)).expect(400)
                assertThat(error["code"].asText()).isEqualTo("INVALID_INPUT")
                assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly("GATE_DUE_OUT_OF_RANGE" to "dueDate")
            }
        }
        for (date in listOf("2027-01-01", "2027-12-31")) assertThat(write(url(2), due(date), 200, "PATCH")["dueDate"].asText()).isEqualTo(date)
    }

    @Test
    fun `값이 없거나 날짜가 아니면 400이다`() = unchanged {
        for (body in listOf(emptyMap(), due(null), due(""), due("2027-02-30"), due("내일"))) {
            val error = call("PATCH", url(2), body = body).expect(400)
            assertThat(error["violations"].single()["field"].asText()).isEqualTo("dueDate")
        }
    }

    @Test
    fun `결재 중인 게이트도 옮길 수 있고 결재는 그대로 진행되며, 통과하면 옮길 수 없다`() {
        submit()
        assertThat(write(url(1), due("2027-03-15"), 200, "PATCH")["status"].asText()).isEqualTo("IN_REVIEW")
        approve().expect(200)
        version++
        assertThat(gates()[0]["status"].asText()).isEqualTo("PASSED")

        unchanged { assertThat(call("PATCH", url(1), body = due("2027-03-20")).expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION") }
        // 통과한 게이트의 예정일은 기간 변경을 막지 않는다.
        write(url(2), due("2027-06-30"), 200, "PATCH")
        write(path, mapOf("startDate" to "2027-06-01"), 200, "PATCH")
        assertThat(dueDates().first()).isEqualTo("2027-03-15")
    }

    @Test
    fun `프로젝트의 PM만 바꾼다`() {
        val admin = users.create(UUID.randomUUID().toString(), "관리자", SystemRole.ADMIN).login
        val target = url(2)
        task()
        unchanged {
            // 버전이 낡았어도 권한이 먼저다.
            for (login in listOf(engineer, qa, viewer, outsider, admin)) for (v in listOf(version, version - 1)) call("PATCH", target, login, v, due("2027-06-01")).expect(403)
            call("PATCH", target, null, version, due("2027-06-01")).expect(401)
        }
    }

    @Test
    fun `If-Match가 없거나 낡았거나 이 프로젝트의 게이트가 아니면 바뀌지 않는다`() {
        val first = path
        val target = url(2)
        task()
        unchanged {
            assertThat(call("PATCH", target, v = null, body = due("2027-06-01")).expect(400)["violations"][0]["code"].asText()).isEqualTo("IF_MATCH_REQUIRED")
            assertThat(call("PATCH", target, v = version - 1, body = due("2027-06-01")).expect(409)["code"].asText()).isEqualTo("STALE_VERSION")
            call("PATCH", "$path/gates/${UUID.randomUUID()}", body = due("2027-06-01")).expect(404)
            call("PATCH", target.uppercase().replace("/PROJECTS/", "/projects/").replace("/GATES/", "/gates/").replace(id.uppercase(), id), body = due("2027-06-01")).expect(404)
        }
        val foreign = target.removePrefix(first)
        newProject()
        unchanged { call("PATCH", "$path$foreign", body = due("2027-06-01")).expect(404) }
    }

    @Test
    fun `취소한 프로젝트의 게이트는 바꿀 수 없다`() {
        write("$path/cancel", mapOf("reason" to "종료"), 200)
        unchanged { assertThat(call("PATCH", url(2), body = due("2027-06-01")).expect(409)["code"].asText()).isEqualTo("INVALID_TRANSITION") }
    }

    @Test
    fun `게이트를 옮기는 저장과 기간을 줄이는 저장이 겹치면 한 건만 성공한다`() {
        write(url(4), due("2027-11-30"), 200, "PATCH")
        val target = url(4)
        val results = race({ call("PATCH", target, body = due("2027-12-31")) }, { call("PATCH", path, body = mapOf("endDate" to "2027-11-30")) })
        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        assertThat(gates().last()["dueDate"].asText()).isLessThanOrEqualTo(get(path)["endDate"].asText())
    }
}
