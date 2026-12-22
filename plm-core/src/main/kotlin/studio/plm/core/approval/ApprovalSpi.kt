package studio.plm.core.approval

import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.user.Actor
import java.time.Instant

/** 결재 대상 유형. 같은 유형명이라도 모듈이 다르면 다른 대상이다. */
data class SubjectType(val module: String, val entityType: String)

/** 결재 전이 콜백에 넘기는 불변 정보. */
data class ApprovalTransitionContext(
    val approvalId: String,
    val subject: ExternalArtifactRef,
    val scope: ScopeRef,
    val requesterId: String,
    /** 이번 전이를 일으킨 사용자(상신자·최종 승인자·반려자·회수자). */
    val actor: Actor,
    val comment: String?,
    val occurredAt: Instant,
)

/**
 * 결재 대상 모듈이 등록하는 상태 전이 SPI.
 *
 * 엔진은 [supports]가 참인 빈이 정확히 하나일 때만 진행한다. 각 콜백은 엔진과 같은 트랜잭션에서
 * 해당 전이당 한 번 실행되며, 예외를 던지면 결재 단계와 대상 변경이 함께 롤백된다.
 */
interface ApprovalTargetHandler {
    fun supports(subjectType: SubjectType): Boolean

    /** 요청·단계 행이 flush된 뒤 호출된다. active_request_id FK를 바로 연결할 수 있다. */
    fun onSubmitted(context: ApprovalTransitionContext)

    /** 마지막 단계가 승인됐을 때만 호출된다. 중간 승인에서는 호출되지 않는다. */
    fun onApproved(context: ApprovalTransitionContext)

    fun onRejected(context: ApprovalTransitionContext)

    fun onWithdrawn(context: ApprovalTransitionContext)
}

/** 파사드가 scope 모듈에 넘기는 결정 요청. 쓰기 트랜잭션 밖에서 읽은 스칼라만 담는다. */
data class ApprovalDecisionCommand(
    val approvalId: String,
    val scope: ScopeRef,
    val decision: ApprovalDecision,
    val comment: String?,
    val actor: Actor,
    /** If-Match로 받은 scope 버전(PMS는 projectVersion). */
    val expectedVersion: Long,
)

data class ApprovalDecisionResult(
    val scope: ScopeRef,
    /** 커밋된 새 scope 버전. */
    val scopeVersion: Long,
    val approval: ApprovalView,
)

/**
 * scope 모듈의 결재 결정 쓰기 서비스.
 *
 * 구현은 자기 쓰기 트랜잭션을 새로 열고, 첫 업무 SQL로 scope 루트를 잠근 뒤(PMS는 pms_project FOR UPDATE)
 * 권한·버전을 확인하고 [ApprovalEngine.decide]를 호출한다. [ApprovalDecisionCommand.scope]는 잠금 전에 읽은
 * 값이므로 엔진 호출 때 그대로 넘겨 실제 요청과 다시 대조하게 한다.
 */
interface ApprovalDecisionHandler {
    fun supports(scopeModule: String): Boolean

    fun decide(command: ApprovalDecisionCommand): ApprovalDecisionResult
}

/** 현재 사용자가 읽을 수 있는 scope의 결재함용 정보. */
data class ApprovalScopeAccess(
    val scopeId: String,
    /** 다음 쓰기의 If-Match에 넣을 현재 버전. */
    val version: Long,
    /** 결재 참여자가 아니어도 상세를 볼 수 있는 관리자(PMS는 PM 또는 ADMIN)인지. */
    val manager: Boolean,
)

/** 공통 결재함이 scope별 조회 권한과 버전을 얻는 SPI. 등록되지 않은 모듈의 결재는 노출하지 않는다. */
interface ApprovalScopeReader {
    fun supports(scopeModule: String): Boolean

    /** 읽을 수 있는 scope만 담아 반환한다. 권한이 없거나 없는 ID는 결과에서 뺀다. */
    fun readable(scopeIds: Set<String>, actor: Actor): Map<String, ApprovalScopeAccess>
}

/**
 * scope 선조회 직후, 쓰기 트랜잭션 시작 전에 호출되는 테스트 전용 지점(H1 장벽).
 *
 * 운영에는 구현 빈을 등록하지 않는다. 테스트는 testFixtures의 no-op 또는 장벽 구현을 등록한다.
 */
fun interface ApprovalScopeProbe {
    fun afterScopeResolved(approvalId: String, scope: ScopeRef)
}
