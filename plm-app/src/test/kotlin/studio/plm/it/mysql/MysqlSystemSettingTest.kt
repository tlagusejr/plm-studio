package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.core.user.SystemRole

@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlSystemSettingTest : MysqlPdmFixture() {
    @Test
    fun mysqlSystemSettingMigrationAndSeed() {
        assertThat(count("select count(*) from flyway_schema_history where version = '202612230026' and success = 1")).isEqualTo(1)
        val keys = jdbc.queryForList("select setting_key from core_system_setting", String::class.java)
        assertThat(keys).containsExactlyInAnyOrder("UI_NOTICE_BANNER", "UI_DEFAULT_PAGE_SIZE", "UPLOAD_POLICY_NOTICE", "SESSION_IDLE_NOTICE")
        assertThat(count("select count(*) from core_system_setting where setting_key = 'UI_NOTICE_BANNER' and setting_value = '' and is_public = 1")).isOne()
    }

    @Test
    fun mysqlSystemSettingSameVersionCommitsOnce() {
        val key = "UPLOAD_POLICY_NOTICE"
        val first = login(SystemRole.ADMIN)
        val second = login(SystemRole.ADMIN)
        fun current() = call("GET", "/admin/settings", first).expect(200)["items"].single { it["key"].asText() == key }
        fun audits() = count("select count(*) from core_audit_log where scope_module = 'CORE' and scope_id = 'SETTING' and subject_id = ?", key)
        repeat(5) {
            val version = current()["version"].asLong()
            val before = audits()
            fun put(user: String) = call("PUT", "/admin/settings/$key", user, version, mapOf("value" to "안내-$version-$user"))
            val replies = race({ put(first) }, { put(second) })
            replies.single { it.status != 200 }.expect(409, "STALE_VERSION")
            val saved = replies.single { it.status == 200 }.json
            assertThat(saved["version"].asLong()).isEqualTo(version + 1)
            assertThat(current()).isEqualTo(saved)
            assertThat(audits()).isEqualTo(before + 1)
        }
    }
}
