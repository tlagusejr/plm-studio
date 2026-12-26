package studio.plm.it.observability

import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.app.observability.*
import java.io.File
import kotlin.reflect.full.primaryConstructor

class ClientErrorContractTest {
    private val spec = File(System.getProperty("plm.repo.root"), "docs/common/client-errors.yaml").reader().use {
        jacksonObjectMapper().valueToTree<com.fasterxml.jackson.databind.JsonNode>(
            Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load<Any>(it),
        )
    }

    @Test
    fun `전용 계약에 접수와 관리자 조회의 실제 응답 및 제한을 명시한다`() {
        val paths = spec["paths"]
        assertThat(paths.size()).isEqualTo(2)
        val responses = paths["/api/v1/client-errors"]["post"]["responses"]
        assertThat(responses.fieldNames().asSequence().toSet()).containsExactlyInAnyOrder("202", "400", "401", "403", "413", "429", "503")
        for (status in listOf("202", "413", "429", "503")) assertThat(responses[status].has("content")).isFalse()
        assertThat(responses["429"]["headers"]["Retry-After"]["required"].asBoolean()).isTrue()
        val get = paths["/api/v1/admin/monitoring/client-errors"]["get"]
        assertThat(get["responses"].fieldNames().asSequence().toSet()).containsExactlyInAnyOrder("200", "400", "401", "403")
        assertThat(get["parameters"][0]["schema"]["default"].asInt()).isEqualTo(50)
        assertThat(get["parameters"][0]["schema"]["maximum"].asInt()).isEqualTo(100)
    }

    @Test
    fun `필드와 허용 목록이 서버와 일치한다`() {
        val schemas = spec["components"]["schemas"]
        for (type in listOf(ClientErrorReport::class, ClientErrorEvent::class, ClientErrorList::class)) {
            val schema = schemas[type.simpleName]
            assertThat(schema["properties"].fieldNames().asSequence().toSet())
                .isEqualTo(type.primaryConstructor!!.parameters.map { it.name }.toSet())
            assertThat(schema["additionalProperties"].asBoolean()).isFalse()
        }
        fun values(key: String, schema: String = "ClientErrorReport") =
            schemas[schema]["properties"][key]["enum"].map { it.asText() }
        assertThat(values("kind")).isEqualTo(ClientErrorKind.entries.map { it.name })
        assertThat(values("screen")).isEqualTo(ClientScreen.entries.map { it.name })
        assertThat(values("bundle")).isEqualTo(ClientBundle.entries.map { it.name })
        assertThat(values("name")).isEqualTo(ClientErrorName.entries.map { it.name })
        assertThat(values("summary", "ClientErrorEvent")).isEqualTo(ClientErrorKind.entries.map { it.summary })
        assertThat(values("storage", "ClientErrorList")).isEqualTo(ClientErrorStorage.entries.map { it.name })
    }
}
