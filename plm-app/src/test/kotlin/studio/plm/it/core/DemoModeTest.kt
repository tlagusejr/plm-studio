package studio.plm.it.core

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.core.annotation.Order
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import studio.plm.app.demo.DemoSeedService
import studio.plm.core.testkit.UserDeactivator
import studio.plm.core.user.UserService
import studio.plm.pms.api.DemoContributor

private val DEMO_LOGINS = arrayOf("admin", "director", "engineer", "outsider", "pm", "qa", "viewer")

@CoreIntegrationTest
@TestPropertySource(properties = ["plm.demo-mode.enabled=true", "plm.demo-mode.seed=true"])
class DemoModeTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val seeds: DemoSeedService,
    @Autowired private val users: UserService,
    @Autowired private val deactivator: UserDeactivator,
    @Autowired private val jdbc: JdbcClient,
) {
    @Test
    fun `데모 사용자 목록은 헤더 없이 7계정을 공개한다`() {
        mvc.get("/api/v1/demo/users").andExpect {
            status { isOk() }
            jsonPath("$.items[*].login") { value(DEMO_LOGINS.toList()) }
            jsonPath("$.items[0].systemRole") { value("ADMIN") }
            jsonPath("$.items[0].displayName") { isNotEmpty() }
            jsonPath("$.items[0].id") { isNotEmpty() }
        }
    }

    @Test
    fun `me는 대소문자와 무관하게 활성 사용자를 해석한다`() {
        mvc.get("/api/v1/me") { header("X-Demo-User", "PM") }.andExpect {
            status { isOk() }
            jsonPath("$.login") { value("pm") }
            jsonPath("$.systemRole") { value("USER") }
        }
    }

    @Test
    fun `me는 헤더 누락·중복·미존재·비활성이면 401이다`() {
        val inactive = users.create("inactive-demo", "비활성")
        deactivator.deactivate(inactive.id)

        mvc.get("/api/v1/me").andExpect { status { isUnauthorized() } }
        mvc.get("/api/v1/me") { header("X-Demo-User", "pm", "admin") }.andExpect { status { isUnauthorized() } }
        listOf(" ", "nobody", "inactive-demo").forEach { login ->
            mvc.get("/api/v1/me") { header("X-Demo-User", login) }.andExpect {
                status { isUnauthorized() }
                jsonPath("$.code") { value("UNAUTHENTICATED") }
            }
        }
    }

    @Test
    fun `다시 시드해도 중복을 만들거나 사용자가 고친 값을 덮지 않는다`() {
        val before = jdbc.sql("select display_name from core_user where login = 'viewer'").query(String::class.java).single()
        jdbc.sql("update core_user set display_name = '직접 고친 이름' where login = 'viewer'").update()
        try {
            seeds.seedAll()
            assertThat(users.findByLogin("viewer")!!.displayName).isEqualTo("직접 고친 이름")
            assertThat(users.listActive().map { it.login }).containsExactly(*DEMO_LOGINS)
        } finally {
            jdbc.sql("update core_user set display_name = ? where login = 'viewer'").param(before).update()
        }
    }
}

/** 데모는 켜고 시드는 끈 상태에서 뒤 순서 기여자의 실패를 재현한다. */
@CoreIntegrationTest
@TestPropertySource(properties = ["plm.demo-mode.enabled=true"])
@Import(DemoSeedRollbackTest.FailingContributor::class)
class DemoSeedRollbackTest(@Autowired private val seeds: DemoSeedService, @Autowired private val users: UserService) {

    @TestConfiguration
    class FailingContributor {
        @Bean
        @Order(20)
        fun failingContributor(users: UserService) = object : DemoContributor {
            override fun seed() {
                check(users.findByLogin("pm") != null) { "사용자 기여자가 먼저 실행돼야 한다" }
                error("프로젝트 시드 실패")
            }
        }
    }

    @Test
    fun `시드 스위치가 꺼져 있으면 데모만으로는 데이터를 넣지 않는다`() {
        assertThat(users.listActive()).isEmpty()
    }

    @Test
    fun `중간 기여자가 실패하면 앞선 사용자 시드까지 모두 롤백된다`() {
        assertThatThrownBy { seeds.seedAll() }.hasMessage("프로젝트 시드 실패")
        assertThat(users.listActive()).isEmpty()
    }
}
