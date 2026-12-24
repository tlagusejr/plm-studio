package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.ApplicationContextInitializer
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.core.env.StandardEnvironment
import org.springframework.core.env.SystemEnvironmentPropertySource
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ContextConfiguration
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get as httpGet
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import java.util.UUID

/** 트리 조회 깊이 설정의 HTTP 동작. BOM을 실제 API로 쌓는다. */
abstract class BomTreeDepthFixture : PdmFixture() {
    protected lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    protected val JsonNode.id: String get() = this["id"].asText()
    protected val JsonNode.revisionId: String get() = this["revision"]["revisionId"].asText()

    protected fun part(number: String): JsonNode =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to "품목 $number", "unit" to "EA"), scope.editor, 201)

    protected fun line(child: JsonNode, childBom: JsonNode? = null, quantity: String = "1", sortNo: Int = 1) = mapOf(
        "sortNo" to sortNo,
        "childPartId" to child.id,
        "childPartRevisionId" to child.revisionId,
        "childBomRevisionId" to childBom?.revisionId,
        "quantity" to quantity,
        "unit" to "EA",
        "note" to null,
    )

    protected fun bom(root: JsonNode, vararg lines: Map<String, Any?>): JsonNode {
        val created = write(scope, "POST", "/boms", mapOf("rootPartId" to root.id, "rootPartRevisionId" to root.revisionId), scope.editor, 201)
        return write(scope, "PUT", "/boms/${created.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines.toList()), scope.editor)
    }

    /** 전개 깊이가 [depth]부터 1까지인 BOM들. 첫 번째가 가장 깊고, 깊이 d인 BOM은 `chain[depth - d]`다. */
    protected fun chain(depth: Int): List<JsonNode> {
        val parts = List(depth + 1) { part("T-${1000 + it}") }
        var child: JsonNode? = null
        return (depth - 1 downTo 0).map { index ->
            bom(parts[index], line(parts[index + 1], child)).also { child = it }
        }.reversed()
    }

    protected fun List<JsonNode>.ofDepth(depth: Int) = this[size - depth]

    protected fun treeDepths(bomId: String, query: String = ""): List<Int> =
        get(scope, "/boms/$bomId/tree$query")["item"]["nodes"].map { it["depth"].asInt() }

    protected fun assertTooDeep(path: String) {
        val reply = call("GET", "${scope.path}$path", scope.viewer)
        val error = reply.expect(400, "INVALID_INPUT")
        assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly("OUT_OF_RANGE" to "tree")
        // 화면(asBomTreeLimit)이 이 문구로 깊이 초과를 노드 수 초과와 구분한다.
        assertThat(error["violations"].single()["message"].asText()).matches("BOM 레벨은 [0-9]+을 넘을 수 없습니다\\.")
        assertThat(error.has("item")).isFalse()
    }

    protected fun exportStatus(bomId: String): Int =
        mvc.perform(httpGet("/api/v1${scope.path}/boms/$bomId/export").header("X-Demo-User", scope.viewer)).andReturn().response.status

    /** 트리 설정과 무관하게 엑셀은 100단까지다. */
    protected fun assertExportStaysAt100(chain: List<JsonNode>) {
        assertThat(exportStatus(chain.ofDepth(100).id)).isEqualTo(200)
        assertThat(exportStatus(chain.ofDepth(101).id)).isEqualTo(400)
        assertTooDeep("/boms/${chain.ofDepth(101).id}/export")
    }
}

@PdmIntegrationTest
class BomTreeDepthDefaultHttpTest : BomTreeDepthFixture() {
    @Test
    fun `BOM-19 기본값 100은 100단까지 전부 주고 101단은 자르지 않고 400이며 파라미터로 늘릴 수 없다`() {
        val chain = chain(101)

        assertThat(treeDepths(chain.ofDepth(100).id)).isEqualTo((1..100).toList())
        val deepest = chain.ofDepth(101)
        assertTooDeep("/boms/${deepest.id}/tree")
        assertTooDeep("/boms/${deepest.id}/tree?revisionId=${deepest.revisionId}")
        listOf("maxDepth=9999", "max-tree-depth=9999", "depth=9999", "plm.pdm.bom.max-tree-depth=9999").forEach {
            assertTooDeep("/boms/${deepest.id}/tree?$it")
        }
        assertThat(treeDepths(chain.ofDepth(100).id, "?maxDepth=1")).hasSize(100)
    }

    @Test
    fun `BOM-19 깊이를 넘는 BOM도 404와 403을 먼저 판정한다`() {
        val deepest = chain(101).first()
        val otherScope = newScope()
        fun status(path: String, login: String?) = call("GET", path, login).status

        assertThat(status("${scope.path}/boms/${deepest.id}/tree", null)).isEqualTo(401)
        assertThat(status("${scope.path}/boms/${deepest.id}/tree", scope.outsider)).isEqualTo(403)
        assertThat(status("${otherScope.path}/boms/${deepest.id}/tree", otherScope.viewer)).isEqualTo(404)
        assertThat(status("${scope.path}/boms/${UUID.randomUUID()}/tree", scope.viewer)).isEqualTo(404)
        assertThat(status("${scope.path}/boms/${deepest.id}/tree?revisionId=${UUID.randomUUID()}", scope.viewer)).isEqualTo(404)
    }

    @Test
    fun `BOM-19 깊이 초과는 조회만 거절하고 저장은 기존처럼 받는다`() {
        val chain = chain(101)
        val deepest = chain.first()
        val root = get(scope, "/boms/${deepest.id}")["item"]
        val kept = root["lines"][0]
        val saved = write(
            scope, "PUT", "/boms/${deepest.id}",
            mapOf(
                "rootPartRevisionId" to root["rootPartRevisionId"].asText(),
                "lines" to listOf(
                    mapOf(
                        "lineKey" to kept["lineKey"].asText(),
                        "sortNo" to 1,
                        "childPartId" to kept["childPartId"].asText(),
                        "childPartRevisionId" to kept["childPartRevisionId"].asText(),
                        "childBomRevisionId" to kept["childBomRevisionId"].asText(),
                        "quantity" to "2",
                        "unit" to "EA",
                        "note" to null,
                    ),
                ),
            ),
        )

        assertThat(saved["lines"][0]["quantity"].asText()).isEqualTo("2")
        assertTooDeep("/boms/${deepest.id}/tree")
    }
}

/** 운영에서 쓰는 환경 변수 이름으로 값을 바꾼다. Spring Boot가 이 이름을 설정 키에 바로 이으므로 application.yml의 자리표시자보다 먼저 적용된다. */
class SmallTreeDepthEnvironment : ApplicationContextInitializer<ConfigurableApplicationContext> {
    override fun initialize(context: ConfigurableApplicationContext) {
        context.environment.propertySources.replace(
            StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
            SystemEnvironmentPropertySource(
                StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                mapOf("PLM_PDM_BOM_MAX_TREE_DEPTH" to "10"),
            ),
        )
    }
}

@PdmIntegrationTest
@ContextConfiguration(initializers = [SmallTreeDepthEnvironment::class])
class BomTreeDepthSmallHttpTest(@Autowired private val jdbc: JdbcTemplate) : BomTreeDepthFixture() {
    @Test
    fun `BOM-20 환경 변수로 낮춘 10단은 10단까지 주고 11단은 400이며 엑셀은 100단 그대로다`() {
        val chain = chain(101)

        assertThat(treeDepths(chain.ofDepth(10).id)).isEqualTo((1..10).toList())
        assertTooDeep("/boms/${chain.ofDepth(11).id}/tree")
        assertTooDeep("/boms/${chain.ofDepth(11).id}/tree?maxDepth=9999")
        assertExportStaysAt100(chain)
    }

    @Test
    fun `BOM-20 한도 안의 조회는 행·순서·누계가 그대로다`() {
        val a = part("K-100")
        val b = part("K-110")
        val c = part("K-120")
        val bomB = bom(b, line(c, quantity = "3"))
        val bomA = bom(a, line(b, bomB, "2", 1), line(c, quantity = "5", sortNo = 2))

        val nodes = get(scope, "/boms/${bomA.id}/tree")["item"]["nodes"]

        assertThat(nodes.map { listOf(it["depth"].asText(), it["line"]["childPartNumber"].asText(), it["totalQuantity"].asText()) })
            .containsExactly(listOf("1", "K-110", "2"), listOf("2", "K-120", "6"), listOf("1", "K-120", "5"))
    }

    @Test
    fun `BOM-20 손상된 순환 데이터는 한도 안에서 한 바퀴만 주고 한 바퀴가 한도를 넘으면 400이다`() {
        val chain = chain(11)
        val root = chain.ofDepth(10)
        closeCycle(from = chain.ofDepth(1), to = root)

        // 10단 고리: 열 번째 행이 다시 루트를 가리키지만 더 펼치지 않는다.
        val nodes = get(scope, "/boms/${root.id}/tree")["item"]["nodes"]
        assertThat(nodes.map { it["depth"].asInt() }).isEqualTo((1..10).toList())
        assertThat(nodes.last()["line"]["childBomRevisionId"].asText()).isEqualTo(root.revisionId)

        // 11단 고리: 같은 데이터에서 되돌아가는 자리만 한 단 위로 옮긴다.
        closeCycle(from = chain.ofDepth(1), to = chain.ofDepth(11))
        assertTooDeep("/boms/${chain.ofDepth(11).id}/tree")
        // 방금까지 열리던 같은 BOM이므로 옮긴 자리 말고는 거절될 이유가 없다.
        assertTooDeep("/boms/${root.id}/tree")
    }

    /** API가 막는 순환을 DB에 직접 만든다. [from]의 라인이 [to]의 루트 품목과 BOM 개정을 가리키게 한다. */
    private fun closeCycle(from: JsonNode, to: JsonNode) {
        val changed = jdbc.update(
            "update pdm_bom_line set child_part_id = ?, child_part_revision_id = ?, child_bom_revision_id = ? where bom_revision_id = ?",
            to["rootPartId"].asText(), to["rootPartRevisionId"].asText(), to.revisionId, from.revisionId,
        )
        assertThat(changed).isEqualTo(1)
    }
}

@PdmIntegrationTest
@TestPropertySource(properties = ["plm.pdm.bom.max-tree-depth=200"])
class BomTreeDepthLargeHttpTest : BomTreeDepthFixture() {
    @Test
    fun `BOM-20 200으로 올리면 200단까지 주고 201단은 400이며 엑셀은 100단 그대로다`() {
        val chain = chain(201)

        assertThat(treeDepths(chain.ofDepth(200).id)).isEqualTo((1..200).toList())
        assertTooDeep("/boms/${chain.ofDepth(201).id}/tree")
        assertExportStaysAt100(chain)
    }
}
