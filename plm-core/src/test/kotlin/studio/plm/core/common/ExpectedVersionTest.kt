package studio.plm.core.common

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource

class ExpectedVersionTest {
    @Test
    fun `따옴표로 감싼 숫자만 받는다`() {
        assertThat(ExpectedVersion.parse("\"0\"").value).isZero()
        assertThat(ExpectedVersion.parse("\"42\"").value).isEqualTo(42)
    }

    @ParameterizedTest
    @ValueSource(strings = ["42", "W/\"42\"", "*", "\"-1\"", "\"01\"", "\"a\"", "\"1\", \"2\"", "\"9999999999999999999\""])
    fun `형식이 다르면 IF_MATCH_INVALID다`(header: String) {
        assertThatThrownBy { ExpectedVersion.parse(header) }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(it.violations.single().code).isEqualTo(ViolationCode.IF_MATCH_INVALID)
        }
    }

    @Test
    fun `누락은 IF_MATCH_REQUIRED다`() {
        assertThatThrownBy { ExpectedVersion.parse(null) }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.violations.single().code).isEqualTo(ViolationCode.IF_MATCH_REQUIRED)
        }
    }
}
