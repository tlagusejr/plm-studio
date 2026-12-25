package studio.plm.it.admin

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.annotation.DirtiesContext
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import org.springframework.test.web.servlet.put
import studio.plm.PlmStudioApplication
import studio.plm.app.demo.DemoSeedService
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.it.core.CoreIntegrationTest
import studio.plm.it.pdm.PdmFixture
import java.util.UUID

/** 데모 사용자를 비활성화하므로 시드를 쓰는 다른 테스트와 컨텍스트를 나눈다. 이름 속성이 캐시 키를 다르게 만든다. */
@SpringBootTest(
    classes = [PlmStudioApplication::class],
    properties = ["plm.demo-mode.enabled=true", "plm.demo-mode.seed=true", "spring.application.name=demo-users-test"],
)
@AutoConfigureMockMvc
@ActiveProfiles("test")
@Import(SqlCaptureConfiguration::class)
@DirtiesContext
class DemoUsersHttpTest(@Autowired private val seeds: DemoSeedService) : PdmFixture() {
    private fun logins(field: String) = call("GET", "/demo/users", null).expect(200)[field].map { it["login"].asText() }

    private fun put(login: String, active: Boolean) {
        val user = call("GET", "/admin/users", "admin").expect(200)["items"].single { it["login"].asText() == login }
        call("PUT", "/admin/users/${user["id"].asText()}/active", "admin", user["version"].asLong(), mapOf("active" to active)).expect(200)
    }

    @Test
    fun `비활성화한 데모 사용자는 inactiveItems로 옮겨 가고 다시 시드해도 비활성으로 남는다`() {
        val all = listOf("admin", "director", "engineer", "outsider", "pm", "qa", "viewer")
        assertThat(logins("items")).isEqualTo(all)
        assertThat(logins("inactiveItems")).isEmpty()
        assertThat(call("GET", "/admin/audit", "admin").expect(200)["items"]).describedAs("시드가 만든 사용자는 기록하지 않는다").isEmpty()

        listOf("viewer", "pm").forEach { put(it, false) }
        repeat(2) {
            assertThat(logins("items")).isEqualTo(all - setOf("pm", "viewer"))
            val inactive = call("GET", "/demo/users", null).expect(200)["inactiveItems"]
            assertThat(inactive.map { it["login"].asText() }).containsExactly("pm", "viewer")
            assertThat(inactive[0].fieldNames().asSequence().toList()).containsExactlyInAnyOrder("id", "login", "displayName", "systemRole")
            call("GET", "/me", "pm").expect(401, "UNAUTHENTICATED")
            seeds.seedAll()
        }

        put("pm", true)
        val login = "new-${UUID.randomUUID().toString().take(8)}"
        call("POST", "/admin/users", "admin", null, mapOf("login" to login, "displayName" to "새 사용자", "systemRole" to "USER")).expect(201)
        assertThat(logins("items")).isEqualTo((all - "viewer" + login).sorted())
        assertThat(logins("inactiveItems")).containsExactly("viewer")
    }
}

/** 데모 모드가 꺼진 기본 상태. 사용자를 만들지 않는다. 같은 컨텍스트의 테스트가 사용자가 없다고 가정한다. */
@CoreIntegrationTest
class UserAdminDemoOffTest(@Autowired private val mvc: MockMvc) {
    @Test
    fun `데모 모드가 꺼지면 관리자 API는 모두 401이고 데모 사용자 목록은 404다`() {
        val id = UUID.randomUUID()
        val base = "/api/v1/admin"
        val replies = listOf("$base/users", "$base/audit", "$base/users/$id/work").map { mvc.get(it) { header("X-Demo-User", "admin") } } +
            mvc.post("$base/users") { header("X-Demo-User", "admin") } +
            listOf("role", "active").map { mvc.put("$base/users/$id/$it") { header("X-Demo-User", "admin") } }
        assertThat(replies).hasSize(6)
        replies.forEach { it.andExpect { status { isUnauthorized() }; jsonPath("$.code") { value("UNAUTHENTICATED") } } }
        mvc.get("/api/v1/demo/users").andExpect { status { isNotFound() } }
    }
}
