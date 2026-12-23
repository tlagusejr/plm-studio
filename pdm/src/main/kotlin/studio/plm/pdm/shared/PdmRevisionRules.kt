package studio.plm.pdm.shared

import studio.plm.core.common.PlmException
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionView

/** 표시 이름과 감사 기록에 쓰는 `라벨.반복`(예: A.2). */
internal val RevisionView.displayLabel: String get() = "$revisionLabel.$iteration"

/**
 * 최신 개정에서 [change]를 만들 수 있는지 확인한다. 품목과 BOM이 같은 규칙을 쓴다.
 *
 * 문서는 반복을 체크인으로만 만들어 규칙과 안내 문구가 다르므로 쓰지 않는다.
 */
internal fun RevisionView.requireChangeAllowed(change: RevisionChange) {
    when (change) {
        RevisionChange.NEW_ITERATION -> if (lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("새 반복은 최신 개정이 작성 중일 때만 만들 수 있습니다.")
        }
        RevisionChange.NEW_REVISION -> if (lifecycleState != LifecycleState.RELEASED) {
            throw PlmException.invalidTransition("새 개정은 최신 개정이 발행된 뒤에만 만들 수 있습니다.")
        }
    }
}
