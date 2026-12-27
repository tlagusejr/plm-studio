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

/** 산출물 담당자의 역할 변경과 해제. 실제 산출물·결재로 게이트를 통과시킨다. */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class MemberReleaseHttpTest : ProjectFixture() {
    private val member get() = "$path/members/${uid(engineer)}"

    private fun passGate() {
        submit()
        approve().expect(200)
        version++
    }

    private fun refused() = listOf(call("PUT", member, body = mapOf("role" to "PM")), call("DELETE", member)).forEach {
        assertThat(it.expect(409)["code"].asText()).isEqualTo("REFERENCE_IN_USE")
    }

    @Test
    fun `통과한 게이트의 산출물 담당자는 역할을 바꾸고 해제할 수 있으며 기록은 남는다`() = releaseOwnerOfPassedGate()

    @Test
    fun `통과한 게이트의 산출물만 맡은 MEMBER를 PM으로 올릴 수 있다`() {
        passGate()
        assertThat(write(member, mapOf("role" to "PM"), 200, "PUT")["role"].asText()).isEqualTo("PM")
    }

    @Test
    fun `다음 게이트의 산출물도 맡고 있으면 넘길 때까지 해제할 수 없다`() {
        passGate()
        val design = get("$path/gates")["items"][1]["id"].asText()
        val slot = write("$path/deliverables", mapOf("gateId" to design, "title" to "설계서", "ownerId" to uid(engineer), "required" to false))
        refused()

        write("$path/deliverables/${slot["id"].asText()}", mapOf("ownerId" to uid(pm)), 200, "PATCH")
        write(member, emptyMap<String, String>(), 200, "DELETE")
    }

    @Test
    fun `게이트가 통과해도 미해결 티켓 담당자는 해제할 수 없다`() {
        passGate()
        write("$path/tickets", mapOf("kind" to "ISSUE", "title" to "남은 일", "ownerId" to uid(engineer), "severity" to "LOW", "blocking" to false))
        refused()
    }
}
