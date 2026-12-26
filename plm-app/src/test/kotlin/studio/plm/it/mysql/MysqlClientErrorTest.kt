package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.test.context.TestPropertySource
import studio.plm.core.user.SystemRole

@Tag("mysql")
@MysqlPdmIntegrationTest
@TestPropertySource(properties = ["plm.observability.client-error-log-dir="])
class MysqlClientErrorTest : MysqlPdmFixture() {
    @Test
    fun mysqlClientErrorUsesActiveActorAndAdminRole() {
        val user = login()
        val report = mapOf("kind" to "JS", "screen" to "WBS", "name" to "TypeError", "version" to "dev")
        call("POST", "/client-errors", user, body = report).expect(202)
        val path = "/admin/monitoring/client-errors"
        call("GET", path, user).expect(403, "FORBIDDEN")
        val result = call("GET", path, login(SystemRole.ADMIN)).expect(200)
        assertThat(result["items"].first()["userId"].asText()).isEqualTo(uid(user))
    }
}
