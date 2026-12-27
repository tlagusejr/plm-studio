package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.pms.api.fake.EnableApprovalScopeProbe

@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class GateDueDateFormatHttpTest : ProjectFixture() {
    private fun reject(value: Any) {
        val before = get("$path/gates")
        val audit = get("$path/audit")
        val error = call("PATCH", "$path/gates/$gate", body = mapOf("dueDate" to value)).expect(400)
        assertThat(error["code"].asText()).isEqualTo("INVALID_INPUT")
        val violation = error["violations"].single()
        assertThat(violation["code"].asText()).isEqualTo("INVALID_FORMAT")
        assertThat(violation["field"].asText()).isEqualTo("dueDate")
        assertThat(get("$path/gates")).isEqualTo(before)
        assertThat(get("$path/audit")).isEqualTo(audit)
    }

    @Test
    fun `날짜 배열을 거절한다`() = reject(listOf(2027, 6, 15))

    @Test
    fun `시각이 붙은 날짜를 거절한다`() = reject("2027-06-15T10:00:00")

    @Test
    fun `정확한 달력 날짜 문자열만 저장하고 버전과 감사를 한 번만 변경한다`() {
        for (value in listOf(" 2027-06-15 ", "2027-6-15", "2027-02-29", "2027-04-31", "2027-06-15T00:00:00Z", 20270615, true)) {
            reject(value)
        }
        val result = write("$path/gates/$gate", mapOf("dueDate" to "2027-06-15"), 200, "PATCH")
        assertThat(result["dueDate"].asText()).isEqualTo("2027-06-15")
        assertThat(get("$path/gates")["projectVersion"].asLong()).isEqualTo(version)
        val record = get("$path/audit")["items"].single { it["action"].asText() == "GATE_DUE_DATE_CHANGED" }
        assertThat(record["afterState"].asText()).isEqualTo("dueDate=2027-06-15")
    }
}
