package studio.plm.it.pdm

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders

/** 품목·문서 목록의 쪽 조회와, page를 보내지 않는 기존 전체 목록 계약. */
@PdmIntegrationTest
class PdmListPageHttpTest : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @ParameterizedTest
    @ValueSource(strings = ["parts", "documents"])
    fun `쪽은 번호 순서로 겹치거나 빠지지 않고 전체 목록과 같다`(kind: String) {
        listOf("L-03", "L-01", "L-05", "L-02", "L-04").forEach { create(kind, it) }
        val pages = (0..2).map { get(scope, "/$kind?page=$it&size=2") }

        assertThat(pages.map { numbers(it) }).containsExactly(listOf("L-01", "L-02"), listOf("L-03", "L-04"), listOf("L-05"))
        pages.forEachIndexed { index, page ->
            assertThat(page["page"].asInt()).isEqualTo(index)
            assertThat(page["size"].asInt()).isEqualTo(2)
            assertThat(page["totalItems"].asLong()).isEqualTo(5)
            assertThat(page["totalPages"].asInt()).isEqualTo(3)
            assertThat(page["scopeVersion"].asLong()).isEqualTo(scope.version)
        }
        assertThat(pages.flatMap { it["items"].toList() }).isEqualTo(get(scope, "/$kind")["items"].toList())
    }

    @ParameterizedTest
    @ValueSource(strings = ["parts", "documents"])
    fun `page가 없으면 size가 있어도 전체이며 쪽 필드가 없다`(kind: String) {
        listOf("F-1", "F-2", "F-3").forEach { create(kind, it) }
        listOf("/$kind", "/$kind?size=1").forEach { path ->
            val full = get(scope, path)
            assertThat(numbers(full)).containsExactly("F-1", "F-2", "F-3")
            assertThat(full.fieldNames().asSequence().toList()).containsExactlyInAnyOrder("scopeVersion", "items")
        }
    }

    @ParameterizedTest
    @ValueSource(strings = ["parts", "documents"])
    fun `검색은 모든 쪽을 대상으로 하고 특수 문자를 글자 그대로 찾는다`(kind: String) {
        (1..4).forEach { create(kind, "Q-$it", "일반 $it") }
        create(kind, "Q-8", "100% Needle_A")
        create(kind, "Q-9", "100X NeedleXA")

        // 첫 쪽(size=2)에 없는 항목도 검색된다.
        assertThat(numbers(search("/$kind?q={q}&page=0&size=2", "  needle_a "))).containsExactly("Q-8")
        listOf("needle", "0%", "_", "q-", "일반", "없는 값", " ").forEach { q ->
            assertThat(numbers(search("/$kind?q={q}&page=0&size=200", q))).describedAs(q).isEqualTo(numbers(search("/$kind?q={q}", q)))
        }
    }

    @ParameterizedTest
    @ValueSource(strings = ["parts", "documents"])
    fun `범위가 바뀌면 다음 쪽의 scopeVersion이 달라져 알 수 있다`(kind: String) {
        listOf("V-2", "V-4", "V-6").forEach { create(kind, it) }
        val first = get(scope, "/$kind?page=0&size=2")
        create(kind, "V-1")
        val second = get(scope, "/$kind?page=1&size=2")

        assertThat(second["scopeVersion"].asLong()).isEqualTo(first["scopeVersion"].asLong() + 1)
        assertThat(numbers(second)).containsExactly("V-4", "V-6")
        assertThat(second["totalItems"].asLong()).isEqualTo(4)
    }

    @ParameterizedTest
    @ValueSource(strings = ["parts", "documents"])
    fun `끝을 넘은 쪽은 비어 있고 건수는 그대로다`(kind: String) {
        create(kind, "E-1")
        val beyond = get(scope, "/$kind?page=7&size=50")
        assertThat(beyond["items"]).isEmpty()
        assertThat(beyond["totalItems"].asLong()).isEqualTo(1)
        assertThat(beyond["totalPages"].asInt()).isEqualTo(1)
    }

    @ParameterizedTest
    @ValueSource(strings = ["page=-1", "page=1000001", "page=0&size=0", "page=0&size=201", "page=x", "page=", "page=0&size=x"])
    fun `범위를 벗어난 쪽 요청은 줄이지 않고 400으로 거절한다`(query: String) {
        listOf("parts", "documents").forEach { kind ->
            call("GET", "${scope.path}/$kind?$query", scope.viewer).expect(400, "INVALID_INPUT")
        }
    }

    @ParameterizedTest
    @ValueSource(strings = ["parts", "documents"])
    fun `쪽 조회도 같은 권한을 쓰고 다른 범위의 건수를 드러내지 않는다`(kind: String) {
        create(kind, "S-1")
        val other = newScope()
        call("GET", "${scope.path}/$kind?page=0", null).expect(401)
        call("GET", "${scope.path}/$kind?page=0", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "/pdm/scopes/missing/$kind?page=0", scope.viewer).expect(404, "NOT_FOUND")
        assertThat(get(other, "/$kind?page=0")["totalItems"].asLong()).isZero()
    }

    @Test
    fun `이름 검색은 최신 개정의 이름만 본다`() {
        val id = create("parts", "N-1", "옛이름")["id"].asText()
        write(scope, "POST", "/parts/$id/revisions", mapOf("change" to "NEW_ITERATION"), status = 201)
        write(scope, "PUT", "/parts/$id", mapOf("name" to "새이름", "unit" to "EA"))

        assertThat(search("/parts?q={q}&page=0", "옛이름")["totalItems"].asLong()).isZero()
        val found = search("/parts?q={q}&page=0", "새이름")
        assertThat(found["totalItems"].asLong()).isEqualTo(1)
        assertThat(found["items"].single()["revision"]["iteration"].asInt()).isEqualTo(2)
    }

    private fun create(kind: String, number: String, name: String = "이름 $number"): JsonNode = write(
        scope, "POST", "/$kind",
        if (kind == "parts") mapOf("number" to number, "name" to name, "unit" to "EA") else mapOf("number" to number, "title" to name),
        status = 201,
    )

    /** 검색어의 %와 _, 공백을 주소에 안전하게 넣는다. MockMvc가 경로를 템플릿으로 읽으므로 값은 쿼리 변수로 준다. */
    private fun search(suffix: String, q: String): JsonNode {
        val response = mvc.perform(
            MockMvcRequestBuilders.get("/api/v1${scope.path}$suffix", q)
                .header("X-Demo-User", scope.viewer),
        ).andReturn().response
        assertThat(response.status).describedAs(q).isEqualTo(200)
        return mapper.readTree(response.contentAsByteArray)
    }

    private fun numbers(list: JsonNode) = list["items"].map { it["number"].asText() }
}
