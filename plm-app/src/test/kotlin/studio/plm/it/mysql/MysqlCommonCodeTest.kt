package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.dao.DuplicateKeyException
import studio.plm.core.user.SystemRole
import java.util.UUID

@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlCommonCodeTest : MysqlPdmFixture() {
    private val base = "/admin/code-groups"
    private val names = mapOf("nameKo" to "분류", "nameEn" to "Category")

    @Test
    fun mysqlCommonCodeMigrationAndUniqueItemConstraint() {
        assertThat(count("select count(*) from flyway_schema_history where version='202612230025' and success=1")).isOne()
        assertThat(count("select count(*) from core_code_group where code='PART_CATEGORY' and active and system_locked")).isOne()
        val admin = login(SystemRole.ADMIN)
        val code = "A${shortId()}"
        val path = "$base/PART_CATEGORY/items"
        call("POST", path, admin, body = names + ("code" to code)).expect(201)
        call("POST", path, admin, body = names + ("code" to code.lowercase())).expect(409, "DUPLICATE")
        assertThatThrownBy {
            jdbc.update(
                """insert into core_code_item (id,group_code,code,name_ko,name_en,sort_order,active,version,created_at,updated_at)
                   values (?, 'PART_CATEGORY', ?, '분류', 'Category', 1, false, 0, now(6), now(6))""",
                UUID.randomUUID().toString(), code.uppercase(),
            )
        }.isInstanceOf(DuplicateKeyException::class.java)
        call("POST", "$base/DOC_TYPE/items", admin, body = names + ("code" to code)).expect(201)
    }

    @Test
    fun mysqlCommonCodeConcurrentIfMatchCommitsOnce() {
        val first = login(SystemRole.ADMIN)
        val second = login(SystemRole.ADMIN)
        val key = "G${shortId()}".uppercase()
        val path = "$base/$key"
        call("POST", base, first, body = names + ("code" to key)).expect(201)
        val id = call("POST", "$path/items", first, body = names + ("code" to "A")).expect(201).id
        for ((url, subject) in listOf(path to key, "$path/items/$id" to id)) {
            val replies = race(
                { call("PUT", url, first, 0, names + ("nameKo" to "수정 1")) },
                { call("PUT", url, second, 0, names + ("nameKo" to "수정 2")) },
            )
            assertThat(replies.map { it.status }).containsExactlyInAnyOrder(200, 409)
            replies.single { it.status == 409 }.expect(409, "STALE_VERSION")
            assertThat(replies.single { it.status == 200 }.json["version"].asLong()).isOne()
            assertThat(count("select count(*) from core_audit_log where scope_id='CODE' and subject_id=?", subject)).isEqualTo(2)
        }
    }
}
