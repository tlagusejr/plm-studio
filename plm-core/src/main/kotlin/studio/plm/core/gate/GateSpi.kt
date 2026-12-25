package studio.plm.core.gate

import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.Violation
import studio.plm.core.link.ModuleLinkView
import java.time.Instant

/** 검증 훅에 넘기는 게이트 정보. 목록은 생성 시 복사한 불변 사본이다. */
class GateContext(
    val projectId: String,
    val gateId: String,
    val stage: String,
    val actorId: String,
    /** 승인된 산출물의 리비전 참조(revisionId 포함). */
    revisionRefs: Collection<ExternalArtifactRef>,
    links: Collection<ModuleLinkView>,
) {
    val revisionRefs: List<ExternalArtifactRef> = java.util.List.copyOf(revisionRefs)
    val links: List<ModuleLinkView> = java.util.List.copyOf(links)
}

/**
 * 게이트 상신·최종 승인 때 추가로 실행하는 검증. 읽기 전용이며 데이터를 바꾸지 않는다.
 *
 * 등록된 빈이 없어도 PMS 기본 검사는 그대로 시행된다. 위반 코드는 HOOK_VIOLATION을 쓴다.
 */
fun interface GateVerificationHook {
    fun verify(context: GateContext): List<Violation>
}

/**
 * 게이트 통과 참여자 체인의 입력이자 출력.
 *
 * 참여자는 확정한 리비전 참조를 [withAdditionalRevisionRefs]로 덧붙여 다음 참여자에게 넘긴다.
 * baselineId는 core의 [BaselineGatePassParticipant]만 채운다.
 */
class GatePassContext private constructor(
    val scope: ScopeRef,
    val gateId: String,
    val stage: String,
    val actorId: String,
    val revisionRefs: List<ExternalArtifactRef>,
    /** 상신 때 고정한 다른 모듈의 대상. 그 모듈의 참여자가 확인한 뒤 [revisionRefs]에 더한다. */
    val targets: List<GateTarget>,
    val baselineId: String?,
) {
    constructor(
        scope: ScopeRef,
        gateId: String,
        stage: String,
        actorId: String,
        revisionRefs: Collection<ExternalArtifactRef>,
        targets: Collection<GateTarget> = emptyList(),
    ) : this(scope, gateId, stage, actorId, java.util.List.copyOf(revisionRefs), java.util.List.copyOf(targets), null)

    fun withAdditionalRevisionRefs(refs: Collection<ExternalArtifactRef>): GatePassContext {
        check(baselineId == null) { "Baseline이 저장된 뒤에는 항목을 추가할 수 없습니다." }
        return GatePassContext(scope, gateId, stage, actorId, java.util.List.copyOf(revisionRefs + refs), targets, null)
    }

    internal fun withBaseline(id: String): GatePassContext {
        check(baselineId == null) { "게이트당 Baseline은 한 건입니다." }
        return GatePassContext(scope, gateId, stage, actorId, revisionRefs, targets, id)
    }
}

/**
 * 최종 승인과 같은 쓰기 트랜잭션에서 @Order 순으로 실행되는 참여자. 예외는 통과 전체를 롤백한다.
 *
 * core의 기본 참여자는 마지막 순서다. 다른 모듈의 참여자는 그보다 앞 순서로 등록해, 결재 요청을 잠그기 전에
 * [GateTargetSource.lockSealed]로 확인해 둔 개정을 더하기만 한다. 여기서 처음 잠그지 않는다.
 */
fun interface GatePassParticipant {
    fun participate(context: GatePassContext): GatePassContext
}

data class GatePassResult(val baselineId: String, val revisionRefs: List<ExternalArtifactRef>)

/** 게이트 통과 커밋 후 알림용 이벤트. 구독자는 AFTER_COMMIT 단계를 쓴다. */
data class GatePassedEvent(
    val eventId: String,
    val projectId: String,
    val gateId: String,
    val baselineId: String,
    val revisionRefs: List<ExternalArtifactRef>,
    val actorId: String,
    val occurredAt: Instant,
)
