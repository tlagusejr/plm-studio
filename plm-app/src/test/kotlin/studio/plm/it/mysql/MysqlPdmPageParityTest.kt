package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import javax.sql.DataSource

/** 특수 문자와 악센트와 대소문자가 섞인 검색을 한 행짜리 쪽으로 나눠도 전체 목록의 순서와 건수를 지키는지 실제 MySQL에서 본다. */
@Tag("mysql")
@PdmIntegrationTest
@MysqlDataSource
class MysqlPdmPageParityTest : PdmFixture() {
    @Autowired lateinit var db: DataSource

    @Test
    fun literalSearchAndPagesKeepThisCatalogsOrder() {
        db.connection.use {
            check(it.metaData.databaseProductName == "MySQL" && it.metaData.databaseProductVersion.startsWith("8.0."))
            check(it.catalog == "plm_test")
        }
        val scope = newScope()
        val ids = listOf(
            "P_1" to "Caf\u00e9 50% Needle_A",
            "P.1" to "CAFE 50X NeedleXA",
            "P-1" to "Cafe 50% Needle_A",
        ).map { (number, label) ->
            fun create(kind: String, body: Map<String, String>) =
                write(scope, "POST", "/$kind", body, status = 201)
            val p = create("parts", mapOf("number" to number, "name" to label, "unit" to "EA"))
            val d = create("documents", mapOf("number" to number, "title" to label))
            val b = create("boms", mapOf("rootPartId" to p["id"].asText(),
                "rootPartRevisionId" to p["revision"]["revisionId"].asText()))
            mapOf("parts" to p, "documents" to d, "boms" to b).mapValues { it.value["id"].asText() }
        }
        for (kind in listOf("parts", "documents", "boms")) {
            fun read(q: String?, page: Int?): JsonNode {
                val req = MockMvcRequestBuilders.get("/api/v1${scope.path}/$kind").header("X-Demo-User", scope.viewer)
                if (q != null) req.param("q", q)
                if (page != null) req.param("page", page.toString()).param("size", "1")
                val result = mvc.perform(req).andReturn().response
                assertThat(result.status).isEqualTo(200)
                val body = mapper.readTree(result.contentAsByteArray)
                assertThat(body["scopeVersion"].asLong()).isEqualTo(scope.version)
                check(body["items"].isArray)
                return body
            }
            fun keys(r: JsonNode) = r["items"].map { it["id"].asText() }
            val full = keys(read(null, null))
            val created = ids.map { it.getValue(kind) }
            assertThat(full).containsExactlyInAnyOrderElementsOf(created)
            fun verify(q: String?, vararg matches: Int) {
                val wanted = matches.map { created[it] }.toSet()
                val expected = full.filter { it in wanted }
                // Only the paged BOM contract accepts q. Use the known matching fixture IDs.
                if (kind != "boms" && q != null) assertThat(keys(read(q, null))).isEqualTo(expected)
                for (i in 0..expected.size) {
                    val page = read(q, i)
                    assertThat(page["page"].asInt()).isEqualTo(i)
                    assertThat(page["size"].asInt()).isEqualTo(1)
                    assertThat(page["totalItems"].asInt()).isEqualTo(expected.size)
                    assertThat(page["totalPages"].asInt()).isEqualTo(expected.size)
                    assertThat(keys(page)).describedAs("$kind q=$q page=$i").isEqualTo(expected.drop(i).take(1))
                }
            }
            verify(null, 0, 1, 2)
            verify("  needle_a ", 0, 2)
            verify("50%", 0, 2)
            verify("p_1", 0)
            verify("cafe", 1, 2)
            if (kind == "boms") verify(created[0].uppercase(), 0)
        }
    }
}
