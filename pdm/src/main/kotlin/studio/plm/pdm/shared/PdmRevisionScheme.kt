package studio.plm.pdm.shared

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionNumber
import studio.plm.core.revision.RevisionScheme

/** PDM 공통 번호: (A,1) → 반복 (A,2) → 개정 (B,1) … (Z,1) → (AA,1). 품목·BOM·문서가 같은 규칙을 쓴다. */
@Component
class PdmRevisionScheme : RevisionScheme {
    override val module: String = ModuleCodes.PDM

    override fun next(latest: RevisionNumber?, change: RevisionChange): RevisionNumber = when {
        latest == null -> RevisionNumber("A", 1)
        change == RevisionChange.NEW_ITERATION -> latest.copy(iteration = Math.addExact(latest.iteration, 1))
        else -> RevisionNumber(nextLabel(latest.label), 1)
    }

    private fun nextLabel(label: String): String {
        if (label.isEmpty() || label.any { it !in 'A'..'Z' }) throw PlmException.invalidTransition("PDM 개정 라벨을 해석할 수 없습니다: $label")
        val kept = label.trimEnd('Z')
        val wrapped = "A".repeat(label.length - kept.length)
        return if (kept.isEmpty()) "A$wrapped" else kept.dropLast(1) + (kept.last() + 1) + wrapped
    }
}
