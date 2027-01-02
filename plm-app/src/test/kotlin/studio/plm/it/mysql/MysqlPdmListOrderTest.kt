package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test

/** 실제 MySQL collation에서도 전체 목록과 쪽 조회의 순서가 같은지 본다. 기호의 앞뒤 순서 자체는 고정하지 않는다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmListOrderTest : MysqlPdmFixture() {
    @Test
    fun mysqlPdmPagedListsKeepFullListOrderForPunctuation() {
        listOf("P_1", "P1", "P-1-A", "P.1", "P-1", "P.1_B", "P-10").forEach {
            bom(part(it))
            write(scope, "POST", "/ecos", mapOf("number" to it, "title" to "변경"), scope.editor, 201)
        }
        listOf("boms", "ecos").forEach { kind ->
            val full = ids(get(scope, "/$kind"))
            assertThat(full).describedAs(kind).hasSize(7).doesNotHaveDuplicates()
            assertThat((0..3).flatMap { ids(get(scope, "/$kind?page=$it&size=2")) }).describedAs(kind).isEqualTo(full)
        }

        val followed = mutableListOf<String>()
        var after = ""
        do {
            val slice = get(scope, "/ecos?after=$after&size=2")
            followed += ids(slice)
            after = slice["items"].last()["number"].asText()
        } while (slice["hasNext"].asBoolean() && followed.size < 20)
        assertThat(followed).isEqualTo(ids(get(scope, "/ecos")))
    }

    private fun ids(list: JsonNode) = list["items"].map { it.id }
}
