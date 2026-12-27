package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.mock.web.MockMultipartFile
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.bom.ImportCounts
import studio.plm.pdm.bom.ImportError
import studio.plm.pdm.bom.ImportPreview
import studio.plm.pdm.bom.ImportResult
import studio.plm.pdm.bom.ImportRowKind
import studio.plm.pdm.bom.ImportRowView
import studio.plm.pdm.bom.ImportSummary
import studio.plm.pdm.testkit.ImportWorkbook
import java.io.File
import java.security.MessageDigest
import java.util.HexFormat
import kotlin.reflect.full.primaryConstructor

/** docs/common/pdm-import.yaml의 경로·필드·예시·상한이 실제 동작과 어긋나면 실패한다. */
@PdmIntegrationTest
class BulkImportContractTest : PdmFixture() {
    @Autowired private lateinit var mappings: List<RequestMappingHandlerMapping>
    private lateinit var scope: Scope
    private val spec: JsonNode by lazy {
        File(System.getProperty("plm.repo.root"), "docs/common/pdm-import.yaml").reader(Charsets.UTF_8).use {
            mapper.valueToTree(Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load<Any>(it))
        }
    }

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    private fun file(bytes: ByteArray) = MockMultipartFile("file", bytes)

    private fun preview(bytes: ByteArray) = upload("${scope.path}/import/preview", scope.editor, null, file(bytes))

    private fun commit(bytes: ByteArray, confirm: Boolean = false, hashOf: ByteArray = bytes): PdmReply {
        val hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(hashOf))
        return upload("${scope.path}/import/commit", scope.editor, scope.version, file(bytes), mapOf("previewSha256" to hash, "confirmUpdates" to "$confirm"))
    }

    private fun workbook(parts: List<List<Any?>> = emptyList(), bom: List<List<Any?>> = emptyList()) = ImportWorkbook(parts, bom).bytes()

    private fun example(path: String, status: String, name: String): JsonNode =
        spec["paths"]["/pdm/scopes/{scopeId}/import/$path"]["post"]["responses"][status]["content"]["application/json"]["examples"][name]["value"]

    /** 실행마다 달라지는 값만 예시의 값으로 맞춘다. */
    private fun assertMatches(actual: JsonNode, example: JsonNode, vararg volatile: String) {
        val expected = mapper.convertValue(example, LinkedHashMap::class.java)
        val found = mapper.convertValue(actual, LinkedHashMap::class.java)
        volatile.forEach {
            assertThat(found[it]).describedAs(it).hasSameClassAs(expected[it])
            @Suppress("UNCHECKED_CAST")
            (found as MutableMap<Any?, Any?>)[it] = expected[it]
        }
        assertThat(mapper.valueToTree<JsonNode>(withoutNulls(found))).isEqualTo(mapper.valueToTree<JsonNode>(withoutNulls(expected)))
    }

    /** 오류 본문의 빈 field·entityId는 예시에 적지 않는다. 행의 null은 남긴다. */
    private fun withoutNulls(body: Map<*, *>): Map<*, *> = body.mapValues { (key, value) ->
        if (key != "violations") value else (value as List<*>).map { item -> (item as Map<*, *>).filterValues { it != null } }
    }

    @Test
    fun `CONTRACT-01 문서의 경로가 실제 경로와 같고 응답 필드가 DTO와 같다`() {
        val documented = spec["paths"].fields().asSequence().flatMap { (path, item) ->
            item.fieldNames().asSequence().filter { it != "parameters" }.map { "${it.uppercase()} /api/v1$path" }
        }.toList()
        val actual = mappings.flatMap { it.handlerMethods.keys }.flatMap { info ->
            info.patternValues.filter { "/import/" in it && it.startsWith("/api/v1/pdm/") }.flatMap { path -> info.methodsCondition.methods.map { "$it $path" } }
        }
        assertThat(documented).containsExactlyInAnyOrderElementsOf(actual)

        val schemas = spec["components"]["schemas"]
        listOf(ImportCounts::class, ImportSummary::class, ImportRowView::class, ImportError::class, ImportPreview::class, ImportResult::class).forEach { type ->
            val schema = schemas[type.simpleName!!]
            val parameters = type.primaryConstructor!!.parameters
            assertThat(schema["properties"].fieldNames().asSequence().toList()).describedAs(type.simpleName).isEqualTo(parameters.map { it.name })
            assertThat(schema["required"].map { it.asText() }).describedAs("${type.simpleName} required").isEqualTo(parameters.map { it.name })
            parameters.forEach {
                assertThat(schema["properties"][it.name!!]["nullable"]?.asBoolean() ?: false).describedAs("${type.simpleName}.${it.name}").isEqualTo(it.type.isMarkedNullable)
            }
        }
        assertThat(schemas["ImportRowKind"]["enum"].map { it.asText() }).isEqualTo(ImportRowKind.entries.map { it.name })
    }

    @Test
    fun `CONTRACT-02 문서의 예시가 실제 응답과 같다`() {
        write(scope, "POST", "/parts", mapOf("number" to "B-200", "name" to "나사", "unit" to "EA"), status = 201)
        val good = workbook(
            listOf(listOf("A-100", "구동부", null, "EA"), listOf("B-200", "육각 나사", null, "EA")), listOf(listOf("A-100", "B-200", "4", "EA")),
        )
        assertMatches(preview(good).expect(200), example("preview", "200", "valid"), "scopeVersion", "fileSha256")
        assertMatches(commit(good).expect(400), example("commit", "400", "unconfirmed"), "traceId")
        assertMatches(commit(good, hashOf = byteArrayOf(1)).expect(400), example("commit", "400", "changedFile"), "traceId")

        val bad = workbook(listOf(listOf("A-100", "구동부", null, null)))
        assertMatches(preview(bad).expect(200), example("preview", "200", "invalid"), "scopeVersion", "fileSha256")
        assertMatches(commit(bad).expect(400), example("commit", "400", "row"), "traceId")

        assertMatches(commit(good, confirm = true).expect(200), example("commit", "200", "saved"), "scopeId", "scopeVersion")
        scope.version++
        assertMatches(commit(workbook(bom = listOf(listOf("B-200", "A-100", "1", "EA")))).expect(409), example("commit", "409", "cycle"), "traceId")
    }

    @Test
    fun `CONTRACT-03 문서의 양식과 상한이 실제와 같다`() {
        val limits = spec["x-limits"]
        fun violation(bytes: ByteArray) = preview(bytes).expect(400, "INVALID_INPUT")["violations"].single().let { it["field"].asText() to it["code"].asText() }
        fun parts(count: Int) = workbook(List(count) { listOf("P-$it", "이름", null, "EA") })
        val rows = limits["dataRows"].asInt()
        assertThat(preview(parts(rows)).expect(200)["valid"].asBoolean()).isTrue()
        assertThat(violation(parts(rows + 1))).isEqualTo("file" to "OUT_OF_RANGE")

        val row = listOf(listOf("P-1", "이름", null, "EA"))
        // 기본 항목은 5개다(관계 2, 통합문서 1, 시트 2).
        fun entries(count: Int) = ImportWorkbook(row, replace = (6..count).associate { "docProps/$it.xml" to "<a/>" }).bytes()
        val maxEntries = limits["zipEntries"].asInt()
        preview(entries(maxEntries)).expect(200)
        assertThat(violation(entries(maxEntries + 1))).isEqualTo("file" to "OUT_OF_RANGE")
        assertThat(violation(ByteArray(limits["uploadBytes"].asInt() + 1))).isEqualTo("file" to "FILE_TOO_LARGE")

        val template = spec["x-template"]
        assertThat(template.fieldNames().asSequence().toList()).containsExactly("품목", "BOM")
        fun headers(sheet: String) = template[sheet].map { it.asText() }
        preview(ImportWorkbook(row, partHeader = headers("품목"), bomHeader = headers("BOM")).bytes()).expect(200)
        preview(ImportWorkbook(row, partHeader = headers("품목").map { it.removeSuffix("*") }).bytes()).expect(200)
        assertThat(violation(ImportWorkbook(row, partHeader = headers("품목").reversed()).bytes())).isEqualTo("file" to "INVALID_FORMAT")
    }

    @Test
    fun `CONTRACT-04 순환을 포함한 오류 행은 문서대로 rows와 summary에서 빠진다`() {
        listOf("ROOT", "N").forEach { write(scope, "POST", "/parts", mapOf("number" to it, "name" to it, "unit" to "EA"), status = 201) }
        commit(workbook(bom = listOf(listOf("ROOT", "N", "1", "EA")))).expect(200)
        scope.version++

        assertThat(spec["paths"]["/pdm/scopes/{scopeId}/import/preview"]["post"]["description"].asText())
            .contains("오류가 있는 행은 errors에만 있고 rows와 summary에서 빠진다. 순환과 소유자가 아닌 대상도 행 오류다.")
        val body = preview(
            workbook(
                listOf(listOf("NEW", "신규", null, "EA"), listOf("BAD", "단위 없음", null, null)),
                listOf(listOf("N", "ROOT", "2", "EA"), listOf("ROOT", "N", "1", "EA"), listOf("ROOT", "NEW", "1", "EA")),
            ),
        ).expect(200)
        fun at(items: JsonNode) = items.map { it["sheet"].asText() to it["row"].asInt() }
        assertThat(body["valid"].asBoolean()).isFalse()
        assertThat(at(body["errors"])).containsExactly("품목" to 3, "BOM" to 2, "BOM" to 3)
        assertThat(at(body["rows"])).containsExactly("품목" to 2, "BOM" to 4).doesNotContainAnyElementsOf(at(body["errors"]))
        fun counts(created: Int, updated: Int) = mapOf("created" to created, "updated" to updated, "unchanged" to 0)
        assertThat(body["summary"]).isEqualTo(mapper.valueToTree<JsonNode>(mapOf("parts" to counts(1, 0), "boms" to counts(0, 1), "lines" to counts(1, 0))))
    }
}
