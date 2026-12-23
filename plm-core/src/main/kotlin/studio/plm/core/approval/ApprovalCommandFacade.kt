package studio.plm.core.approval

import org.springframework.beans.factory.ObjectProvider
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.stereotype.Component
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.event.TransactionGuard
import studio.plm.core.user.Actor
import kotlin.jvm.optionals.getOrNull

/**
 * 결재 ID로 시작하는 결정의 비트랜잭션 진입점.
 *
 * 쓰기 트랜잭션 밖에서 scope 스칼라 두 개만 JDBC로 읽고 scope 모듈의 [ApprovalDecisionHandler]에 넘긴다.
 * JPA를 쓰지 않으므로 읽기 영속성 컨텍스트가 쓰기로 넘어가지 않고, 핸들러의 첫 업무 SQL이 잠금이 된다.
 * 이 클래스에 @Transactional을 붙이지 않는다.
 */
@Component
class ApprovalCommandFacade(
    private val jdbc: JdbcClient,
    private val decisionHandlers: ObjectProvider<ApprovalDecisionHandler>,
    private val probe: ObjectProvider<ApprovalScopeProbe>,
) {
    fun decide(
        approvalId: String,
        decision: ApprovalDecision,
        comment: String?,
        actor: Actor,
        expectedVersion: Long,
    ): ApprovalDecisionResult {
        TransactionGuard.requireInactive("결재 결정 파사드")
        val scope = approvalId.takeIf(EntityIds::isCanonical)?.let(::findScope) ?: throw PlmException.notFound("결재 요청을 찾을 수 없습니다.")
        val handler = handlerFor(scope.module)
        probe.ifAvailable { it.afterScopeResolved(approvalId, scope) }
        return handler.decide(ApprovalDecisionCommand(approvalId, scope, decision, comment, actor, expectedVersion))
    }

    private fun findScope(approvalId: String): ScopeRef? =
        jdbc.sql("select scope_module, scope_id from core_approval_request where id = :id")
            .param("id", approvalId)
            .query { rs, _ -> ScopeRef(rs.getString(1), rs.getString(2)) }
            .optional()
            .getOrNull()

    private fun handlerFor(module: String): ApprovalDecisionHandler {
        val matched = decisionHandlers.orderedStream().filter { it.supports(module) }.toList()
        check(matched.size == 1) { "모듈 $module 의 ApprovalDecisionHandler는 정확히 1개여야 합니다(현재 ${matched.size}개)." }
        return matched.single()
    }
}
