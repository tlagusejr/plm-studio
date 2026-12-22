package studio.plm.pms.delivery

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionNumber

/** 계획 사례: (v1,1)→(v2,1) 번호. */
class PmsRevisionSchemeTest {
    private val scheme = PmsRevisionScheme()

    @Test
    fun `PMS 개정 번호는 v1에서 v2 v3 순서로 올라가고 iteration은 1이다`() {
        assertThat(scheme.module).isEqualTo("PMS")
        val first = scheme.next(null, RevisionChange.NEW_REVISION)
        assertThat(first).isEqualTo(RevisionNumber("v1", 1))
        val second = scheme.next(first, RevisionChange.NEW_REVISION)
        assertThat(second).isEqualTo(RevisionNumber("v2", 1))
        val third = scheme.next(second, RevisionChange.NEW_REVISION)
        assertThat(third).isEqualTo(RevisionNumber("v3", 1))
    }

    @Test
    fun `문자열 정렬이 아니라 숫자를 올리므로 v9 다음은 v10이다`() {
        assertThat(scheme.next(RevisionNumber("v9", 1), RevisionChange.NEW_REVISION)).isEqualTo(RevisionNumber("v10", 1))
    }

    @Test
    fun `PMS는 이터레이션 증가를 지원하지 않는다`() {
        assertThatThrownBy { scheme.next(RevisionNumber("v1", 1), RevisionChange.NEW_ITERATION) }
            .isInstanceOfSatisfying(PlmException::class.java) {
                assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT)
                assertThat(it.violations.single().code).isEqualTo(ViolationCode.INVALID_FORMAT)
                assertThat(it.violations.single().field).isEqualTo("change")
            }
    }
}
