package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.lang.reflect.Field
import java.lang.reflect.Modifier
import java.math.BigDecimal

/** 열을 이름으로 적지 않고 엔티티에서 읽는다. 그래야 새로 생긴 열을 복사에서 빠뜨려도 실패한다. */
class PdmBomLineCopyTest {
    private val columns = PdmBomLine::class.java.declaredFields
        .filterNot { Modifier.isStatic(it.modifiers) || it.isSynthetic }
        .onEach { it.isAccessible = true }

    @Test
    fun `라인 복사는 개정과 라인 키만 새로 받고 나머지 열을 모두 옮긴다`() {
        val source = line()
        // 기본값과 다른 값을 채워야 복사하지 않은 열이 기본값으로 남아 드러난다.
        columns.forEach { it.set(source, sample(it, it.get(source))) }

        val copy = source.copyTo("copy-revision", "copy-key")

        assertThat(copy.bomRevisionId).isEqualTo("copy-revision")
        assertThat(copy.lineKey).isEqualTo("copy-key")
        val copied = columns.filterNot { it.name == "bomRevisionId" || it.name == "lineKey" }
        assertThat(copied).isNotEmpty()
        assertThat(copied.associate { it.name to it.get(copy) }).isEqualTo(copied.associate { it.name to it.get(source) })
        assertThat(copy.id).describedAs("새 행").isNotEqualTo(source.id)
        assertThat(copy.version).describedAs("새 행").isNull()
    }

    private fun line() = PdmBomLine("revision", "key", 0, "part", "part-revision", null, BigDecimal.ONE, "EA", null)

    private fun sample(column: Field, current: Any?): Any = when (column.type) {
        String::class.java -> "sample-${column.name}"
        Int::class.javaPrimitiveType, Int::class.javaObjectType -> (current as Int? ?: 0) + 7
        Boolean::class.javaPrimitiveType, Boolean::class.javaObjectType -> !(current as Boolean? ?: false)
        BigDecimal::class.java -> (current as BigDecimal? ?: BigDecimal.ZERO) + BigDecimal("2.5")
        else -> error("${column.name} 열의 표본 값을 이 테스트에 더하세요: ${column.type}")
    }
}
