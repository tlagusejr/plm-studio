package studio.plm.core.common

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource

class FileNamesTest {
    @ParameterizedTest
    @ValueSource(strings = ["a", "설계 검토서.pdf", ".gitignore", "...", "a..b"])
    fun `경로가 없는 이름을 받는다`(name: String) {
        assertThat(FileNames.isValid(name)).isTrue()
    }

    @ParameterizedTest
    @ValueSource(strings = ["", ".", "..", "../a", "a/b", "a\\b"])
    fun `빈 이름과 경로를 거부한다`(name: String) {
        assertThat(FileNames.isValid(name)).isFalse()
    }

    @Test
    fun `제어 문자를 거부한다`() {
        assertThat(listOf("a\nb", "a\u0000", "a\u007f", "a\u0085").filter(FileNames::isValid)).isEmpty()
    }

    @Test
    fun `255자까지 받는다`() {
        assertThat(FileNames.isValid("a".repeat(255))).isTrue()
        assertThat(FileNames.isValid("a".repeat(256))).isFalse()
    }
}
