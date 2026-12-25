package studio.plm.pdm.change

import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.shared.PdmReleaseCoordinator
import studio.plm.pdm.shared.revisionIds

// ECO와 ECR의 저장·상신이 함께 쓰는 확인. 언제 부르고 다른 확인과 어떤 순서로 둘지는 호출자의 책임이다.

/**
 * 대상과 고정 개정이 없거나 비표준 표기이거나 다른 부모·다른 범위 소속이면 구분 없이 같은 404다. 잠그지 않고 유형별로 한 번에 읽는다.
 */
internal fun PdmReleaseCoordinator.requireTargetsInScope(scopeId: String, targets: List<ReleaseItem>, notFound: String) {
    if (!targets.flatMap { it.revisionIds + it.entityId }.all(EntityIds::isCanonical)) throw PlmException.notFound(notFound)
    val described = describe(scopeId, targets)
    targets.forEach { target ->
        target.revisionIds.forEach { revisionId ->
            val info = described[revisionId]
            if (info?.entityType != target.entityType || info.entityId != target.entityId) throw PlmException.notFound(notFound)
        }
    }
}

internal fun requireDistinctTargets(targets: List<ReleaseItem>, invalid: String) {
    val seen = mutableSetOf<Pair<String, String>>()
    targets.firstOrNull { !seen.add(it.entityType to it.entityId) }?.let {
        throw PlmException.invalidInput(
            invalid,
            Violation(ViolationCode.DUPLICATE_VALUE, "같은 대상을 두 번 넣을 수 없습니다.", "items", it.entityId),
        )
    }
}

internal fun requireNoSelfApproval(actor: Actor, approverIds: List<String>) {
    if (actor.userId in approverIds) {
        throw PlmException.invalidInput(ViolationCode.SELF_APPROVAL, "approverIds", "자신을 결재자로 지정할 수 없습니다.")
    }
}
