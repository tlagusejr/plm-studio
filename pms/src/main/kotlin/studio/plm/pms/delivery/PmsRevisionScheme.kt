package studio.plm.pms.delivery

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionNumber
import studio.plm.core.revision.RevisionScheme

/** PMS 산출물 개정 번호: (v1, 1) → (v2, 1) → (v3, 1). 문자열 정렬이 아니라 마지막 숫자를 올린다. */
@Component
class PmsRevisionScheme : RevisionScheme {
    override val module: String = ModuleCodes.PMS

    override fun next(latest: RevisionNumber?, change: RevisionChange): RevisionNumber {
        if (change != RevisionChange.NEW_REVISION) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "change", "PMS 리비전은 새 번호 개정만 지원합니다.")
        }
        if (latest == null) return RevisionNumber("v1", 1)
        val match = LABEL.matchEntire(latest.label)
            ?: throw PlmException.invalidTransition("PMS 리비전 라벨을 해석할 수 없습니다: ${latest.label}")
        val next = match.groupValues[1].toIntOrNull()?.plus(1)
            ?: throw PlmException.invalidTransition("PMS 리비전 라벨이 너무 큽니다: ${latest.label}")
        return RevisionNumber("v$next", 1)
    }

    private companion object {
        val LABEL = Regex("^v([0-9]{1,9})$")
    }
}
