package studio.plm.core.common

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource

class EntityIdsTest {
    private val id = "0a1b2c3d-4e5f-6789-abcd-ef0123456789"

    @Test
    fun `표준 표기면 받은 ID 그대로 한 번 조회한다`() {
        val asked = mutableListOf<String>()

        val found = EntityIds.findCanonical(id) { asked += it; "row" }

        assertThat(found).isEqualTo("row")
        assertThat(asked).containsExactly(id)
    }

    @Test
    fun `표준 표기여도 행이 없으면 null이다`() {
        assertThat(EntityIds.findCanonical<String>(id) { null }).isNull()
    }

    /** MySQL collation이 같은 행으로 찾아 줄 표기는 조회까지 가면 안 된다(MY-1). */
    @ParameterizedTest
    @ValueSource(
        strings = [
            "0A1B2C3D-4E5F-6789-ABCD-EF0123456789",
            "0a1b2c3d-4e5f-6789-abcd-ef012345678A",
            "0a1b2c3d-4e5f-6789-abcd-ef0123456789 ",
            " 0a1b2c3d-4e5f-6789-abcd-ef0123456789",
            "0a1b2c3d4e5f6789abcdef0123456789",
            "0a1b2c3d-4e5f-6789-abcd-ef0123456789\n",
            "",
        ],
    )
    fun `표준 표기가 아니면 조회하지 않고 null이다`(raw: String) {
        var asked = false

        val found = EntityIds.findCanonical(raw) { asked = true; "row" }

        assertThat(found).isNull()
        assertThat(asked).isFalse()
    }
}
