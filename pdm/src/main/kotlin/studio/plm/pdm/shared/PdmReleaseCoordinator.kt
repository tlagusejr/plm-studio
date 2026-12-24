package studio.plm.pdm.shared

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmReleaseTarget
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo

/** 대상 하나가 고정한 변경 전후 개정. 첫 릴리스이면 변경 후 개정뿐이다. */
internal val ReleaseItem.revisionIds: List<String> get() = listOfNotNull(fromRevisionId, toRevisionId)

/**
 * ECO 대상의 잠금·공통 검증·일괄 전이. 유형 고유 규칙만 [PdmReleaseTarget]에 맡긴다.
 *
 * 호출자는 범위 루트를 잠근 쓰기 트랜잭션 안에서 [lock]을 먼저 부르고 [requireValid] → 전이 순으로 쓴다.
 */
@Service
@Transactional(propagation = Propagation.MANDATORY)
class PdmReleaseCoordinator(
    private val revisions: RevisionService,
    private val targets: ObjectProvider<PdmReleaseTarget>,
) {
    /**
     * 유형 오름차순으로 대상 마스터와 그 변경 전후 개정을 각각 ID 오름차순으로 잠근다. 없는 유형·대상은 404다.
     *
     * 결재 요청·단계보다 먼저 잠가야 하므로 상신은 `ApprovalEngine.submit` 앞, 결정은 `lockForDecision`에서 호출한다.
     * 없는 개정은 여기서 거부하지 않고 [requireValid]가 위반으로 돌려준다.
     */
    fun lock(scopeId: String, items: List<ReleaseItem>) {
        items.groupBy { it.entityType }.toSortedMap().forEach { (type, group) ->
            targetFor(type).lockAll(scopeId, group.map { it.entityId }.distinct().sorted())
            revisions.lockAll(group.flatMap { it.revisionIds })
        }
    }

    /** 표시 정보. 등록되지 않은 유형이나 사라진 개정은 결과에서 빠진다. */
    @Transactional(readOnly = true, propagation = Propagation.SUPPORTS)
    fun describe(scopeId: String, items: List<ReleaseItem>): Map<String, ReleaseRevisionInfo> =
        items.groupBy { it.entityType }.toSortedMap().entries.fold(emptyMap()) { found, (type, group) ->
            val ids = group.flatMap { it.revisionIds }.toSet()
            found + find(type)?.describe(scopeId, ids).orEmpty()
        }

    /**
     * 공통 조건과 유형별 조건을 모두 검사한다. 위반이 있으면 409 RELEASE_BLOCKED이며 아무것도 바꾸지 않는다.
     *
     * @param expected 상신 때는 IN_WORK, 최종 승인 때는 IN_REVIEW
     */
    fun requireValid(scopeId: String, items: List<ReleaseItem>, expected: LifecycleState) {
        val violations = violations(scopeId, items, expected)
        if (violations.isNotEmpty()) throw PlmException(ErrorCode.RELEASE_BLOCKED, "릴리스 조건을 충족하지 못한 대상이 있습니다.", violations)
    }

    /** 상신: 모든 대상을 IN_WORK → IN_REVIEW로 동결한다. */
    fun freeze(scopeId: String, items: List<ReleaseItem>, actor: Actor) = moveAll(scopeId, items, LifecycleState.IN_REVIEW, actor)

    /** 반려·회수: 모든 대상을 IN_REVIEW → IN_WORK로 되돌린다. */
    fun reopen(scopeId: String, items: List<ReleaseItem>, actor: Actor) = moveAll(scopeId, items, LifecycleState.IN_WORK, actor)

    /** 최종 승인: 모든 대상을 IN_REVIEW → RELEASED로 일괄 발행한다. */
    fun release(scopeId: String, items: List<ReleaseItem>, actor: Actor) = moveAll(scopeId, items, LifecycleState.RELEASED, actor)

    private fun moveAll(scopeId: String, items: List<ReleaseItem>, state: LifecycleState, actor: Actor) =
        items.sortedWith(ORDER).forEach { revisions.transition(it.toRevisionId, state, PdmRefs.scope(scopeId), actor) }

    private fun violations(scopeId: String, items: List<ReleaseItem>, expected: LifecycleState): List<Violation> {
        if (items.isEmpty()) return listOf(Violation(ViolationCode.REQUIRED, "변경 대상이 하나 이상 필요합니다.", "items"))
        val found = revisions.findAll(items.flatMap { it.revisionIds })
        val released = items.groupBy { it.entityType }.mapValues { (type, group) ->
            revisions.findLatestReleased(ModuleCodes.PDM, type, group.map { it.entityId })
        }
        val planned = items.mapTo(mutableSetOf()) { it.toRevisionId }
        return buildList {
            items.groupBy { it.entityType to it.entityId }.filterValues { it.size > 1 }.keys.forEach { (_, id) ->
                add(Violation(ViolationCode.DUPLICATE_VALUE, "같은 대상을 두 번 넣을 수 없습니다.", "items", id))
            }
            items.sortedWith(ORDER).forEach { item ->
                val owner = PdmRefs.ref(item.entityType, item.entityId)
                val to = found[item.toRevisionId]?.takeIf { it.belongsTo(item) }
                when {
                    to == null -> add(item.violation(ViolationCode.REFERENCE_NOT_FOUND, "대상 개정을 찾을 수 없습니다."))
                    revisions.findLatest(owner)?.id != to.id -> add(item.violation(ViolationCode.REVISION_NOT_LATEST, "최신 개정만 릴리스할 수 있습니다."))
                    to.lifecycleState != expected -> add(item.violation(ViolationCode.REVISION_NOT_EDITABLE, "대상 개정의 상태가 $expected 가 아닙니다."))
                }
                val from = item.fromRevisionId?.let { id -> found[id]?.takeIf { it.belongsTo(item) } }
                val previous = released.getValue(item.entityType)[item.entityId]
                when {
                    item.fromRevisionId == null ->
                        if (previous != null) {
                            add(item.violation(ViolationCode.REQUIRED, "이미 릴리스된 개정이 있어 변경 전 개정을 지정해야 합니다."))
                        }
                    from == null || from.lifecycleState != LifecycleState.RELEASED ->
                        add(item.violation(ViolationCode.REFERENCE_NOT_FOUND, "변경 전 개정은 같은 대상의 릴리스된 개정이어야 합니다."))
                    from.id != previous?.id ->
                        add(item.violation(ViolationCode.REVISION_NOT_LATEST, "변경 전 개정은 가장 최근에 릴리스된 개정이어야 합니다."))
                }
            }
            items.groupBy { it.entityType }.toSortedMap().forEach { (type, group) ->
                addAll(targetFor(type).validate(scopeId, group.sortedWith(ORDER), planned))
            }
        }
    }

    private fun RevisionView.belongsTo(item: ReleaseItem) =
        ownerRef.withoutRevision() == PdmRefs.ref(item.entityType, item.entityId)

    private fun ReleaseItem.violation(code: ViolationCode, message: String) = Violation(code, message, "items", entityId)

    private fun find(entityType: String) = targets.singleFor(entityType, "PdmReleaseTarget") { it.entityType }

    private fun targetFor(entityType: String) = find(entityType) ?: throw PlmException.notFound("릴리스할 수 없는 대상 유형입니다: $entityType")

    private companion object {
        val ORDER = compareBy<ReleaseItem>({ it.entityType }, { it.entityId }, { it.toRevisionId })
    }
}
