package studio.plm.it.pdm.bom

import org.assertj.core.api.Assertions.assertThatCode
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource
import org.springframework.boot.builder.SpringApplicationBuilder
import studio.plm.PlmStudioApplication

/** 잘못된 트리 깊이 설정은 실제 앱 기동을 실패시킨다. */
class BomTreeDepthStartupTest {
    private fun start(argument: String) =
        SpringApplicationBuilder(PlmStudioApplication::class.java).profiles("test").run("--server.port=0", argument).close()

    @ParameterizedTest(name = "BOM-21 잘못된 값 [{0}]은 키와 허용 범위를 알리며 기동에 실패한다")
    @ValueSource(strings = ["0", "-1", "5001", "abc", "1.5", "99999999999", "", " "])
    fun rejects(value: String) {
        listOf("--PLM_PDM_BOM_MAX_TREE_DEPTH=$value", "--plm.pdm.bom.max-tree-depth=$value").forEach {
            assertThatThrownBy { start(it) }.hasStackTraceContaining("plm.pdm.bom.max-tree-depth는 1 이상 5000 이하의 정수여야 합니다.")
        }
    }

    @ParameterizedTest(name = "BOM-21 경계값 [{0}]은 기동한다")
    @ValueSource(strings = ["1", "5000"])
    fun accepts(value: String) {
        assertThatCode { start("--PLM_PDM_BOM_MAX_TREE_DEPTH=$value") }.doesNotThrowAnyException()
    }
}
