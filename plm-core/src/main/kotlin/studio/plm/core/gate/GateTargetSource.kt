package studio.plm.core.gate

import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor

/** 게이트가 기준으로 지정한 다른 모듈의 개정. [ref]는 revisionId를 포함하고 [scopeId]는 그 모듈이 판정한 소속이다. */
data class GateTarget(val ref: ExternalArtifactRef, val scopeId: String) {
    init {
        requireNotNull(ref.revisionId) { "게이트 대상은 개정까지 가리켜야 합니다." }
    }
}

/** 지정하려는 개정. [problem]이 null이면 지금 지정할 수 있다. */
data class GateTargetCandidate(val target: GateTarget, val problem: ViolationCode?)

/** 읽을 수 있는 사람에게만 보여 주는 표시 정보. */
data class GateTargetInfo(
    val number: String,
    val name: String,
    val revisionLabel: String,
    /** 용도가 있는 유형(BOM)만 값이 있다. */
    val usage: String?,
)

/** 잠근 뒤 확인한 결과. [readable]은 [problems] 가운데 행위자에게 상세를 알려도 되는 대상이다. */
data class GateTargetCheck(val problems: Map<ExternalArtifactRef, ViolationCode>, val readable: Set<ExternalArtifactRef>)

/**
 * 게이트 대상을 가진 모듈이 등록하는 포트. 모듈당 하나만 등록한다.
 *
 * 대상이 될 수 있는 개정은 그 객체의 가장 최근 발행본뿐이다. 아니면 발행 전은 [ViolationCode.COMPONENT_NOT_RELEASED],
 * 최신이 아닌 발행본은 [ViolationCode.REVISION_NOT_LATEST]다.
 */
interface GateTargetSource {
    val module: String

    /** 정확히 이 개정을 찾는다. 없거나, 다른 객체의 개정이거나, [actor]가 그 범위의 멤버가 아니면 구분하지 않고 null이다. */
    fun find(ref: ExternalArtifactRef, actor: Actor): GateTargetCandidate?

    /** [scopeIds] 중 [actor]가 멤버인 범위. 전체를 읽는 ADMIN도 멤버가 아니면 빠진다. 범위 행은 읽지 않는다. */
    fun memberScopes(scopeIds: Set<String>, actor: Actor): Set<String>

    /** [actor]가 읽을 수 있는 대상의 표시 정보. 키는 [GateTarget.ref]이며 읽을 수 없는 대상은 결과에서 빠진다. */
    fun describe(targets: List<GateTarget>, actor: Actor): Map<ExternalArtifactRef, GateTargetInfo>

    /** [describe]와 같지만 소속 범위를 모르는 고정된 개정에 쓴다. 범위를 알 수 없는 참조도 결과에서 빠진다. */
    fun describePinned(refs: Collection<ExternalArtifactRef>, actor: Actor): Map<ExternalArtifactRef, GateTargetInfo>

    /** 참조가 가리키는 객체를 [actor]가 읽을 수 있는 것만 남긴다. 어느 범위인지 알 수 없는 참조는 뺀다. */
    fun readable(refs: Collection<ExternalArtifactRef>, actor: Actor): Set<ExternalArtifactRef>

    /**
     * 지금 조건이 맞지 않는 대상과 이유. 잠그지 않는 참고 값이다.
     *
     * 권한을 보지 않으므로 호출자가 읽을 수 있는 사람에게만 상세를 준다.
     */
    fun problems(targets: List<GateTarget>): Map<ExternalArtifactRef, ViolationCode>

    /**
     * 대상의 범위를 ID 오름차순으로 모두 잠근 뒤 마스터와 개정을 잠그고, 그때 커밋된 값으로 [problems]를 판정한다(MANDATORY).
     *
     * 프로젝트를 잠근 뒤, 결재 요청·단계를 잠그기 전에 부른다. 같은 트랜잭션에서 먼저 그 모듈의 범위·개정을 읽지 않는다.
     * 잠금을 얻은 뒤에도 [actor]가 모든 범위의 멤버가 아니면 null이다. 범위 버전은 바꾸지 않는다.
     */
    fun lock(targets: List<GateTarget>, actor: Actor): Map<ExternalArtifactRef, ViolationCode>?

    /**
     * 최종 승인에서 상신 때 고정한 [targets] 전체를 [lock]과 같은 순서로 잠그고 확인한다(MANDATORY).
     *
     * 결재자에게 그 모듈의 권한을 요구하지 않는다. 문제가 없으면 이 트랜잭션의 [GatePassParticipant]가 기준선에 더할 수 있다.
     * 대상이 그 범위에 없으면 [studio.plm.core.common.PlmException]을 던지며, 호출자는 그 내용을 결재자에게 알리지 않는다.
     */
    fun lockSealed(targets: List<GateTarget>, actor: Actor): GateTargetCheck
}
