package studio.plm.core.audit

import org.springframework.data.domain.Limit
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.TraceContext
import studio.plm.core.time.nowUtc
import java.time.Clock

/**
 * 업무 변경과 같은 트랜잭션에 남기는 감사 기록.
 *
 * 상태는 메타 요약만 적는다. 요청 원문, 헤더, 비밀값은 넣지 않는다.
 */
@Service
class AuditLogService(private val logs: CoreAuditLogRepository, private val clock: Clock) {

    @Transactional(propagation = Propagation.MANDATORY)
    fun record(
        actorId: String,
        scope: ScopeRef,
        subject: ExternalArtifactRef,
        action: String,
        beforeState: String? = null,
        afterState: String? = null,
    ) {
        logs.save(
            CoreAuditLog(
                actorId = actorId,
                scope = scope,
                subject = subject,
                action = action,
                beforeState = beforeState?.take(MAX_STATE_LENGTH),
                afterState = afterState?.take(MAX_STATE_LENGTH),
                traceId = TraceContext.currentTraceId(),
                occurredAt = clock.nowUtc(),
            ),
        )
    }

    /** 최신순. 호출자가 scope 접근 권한을 먼저 확인한다. */
    @Transactional(readOnly = true)
    fun list(scope: ScopeRef, limit: Int = DEFAULT_LIMIT): List<AuditView> =
        logs.findByScopeModuleAndScopeIdOrderByOccurredAtDescIdDesc(scope.module, scope.id, Limit.of(limit.coerceIn(1, MAX_LIMIT)))
            .map { it.toView() }

    /** 동일 모듈의 여러 범위(예: CORE/USERS, CORE/CACHE)를 최신순으로 합쳐 조회한다. */
    @Transactional(readOnly = true)
    fun listScopes(module: String, scopeIds: Collection<String>, limit: Int = DEFAULT_LIMIT): List<AuditView> =
        if (scopeIds.isEmpty()) {
            emptyList()
        } else {
            logs.findByScopeModuleAndScopeIdInOrderByOccurredAtDescIdDesc(
                module,
                scopeIds.toSet(),
                Limit.of(limit.coerceIn(1, MAX_LIMIT)),
            ).map { it.toView() }
        }

    /**
     * [hidden] 객체의 기록을 뺀 최신순 목록. 뺀 만큼 더 오래된 기록으로 [limit]까지 채우므로 행 수로 뺀 개수가 드러나지 않는다.
     */
    @Transactional(readOnly = true)
    fun listExcept(scope: ScopeRef, hidden: Set<ExternalArtifactRef>, limit: Int = DEFAULT_LIMIT): List<AuditView> =
        if (hidden.isEmpty()) {
            list(scope, limit)
        } else {
            logs.findWithoutSubjects(scope.module, scope.id, hidden.map { it.entityId }.toSet(), Limit.of(limit.coerceIn(1, MAX_LIMIT)))
                .map { it.toView() }
        }

    /** 이 범위의 기록에 나오는 다른 모듈의 객체. 읽기 권한이 따로 필요한 대상을 가려낼 때 쓴다. */
    @Transactional(readOnly = true)
    fun foreignSubjects(scope: ScopeRef): Set<ExternalArtifactRef> =
        logs.findForeignSubjects(scope.module, scope.id)
            .mapTo(mutableSetOf()) { (module, type, id) -> ExternalArtifactRef(module as String, type as String, id as String) }

    companion object {
        const val DEFAULT_LIMIT = 200
        const val MAX_LIMIT = 1000
        private const val MAX_STATE_LENGTH = 1000
    }
}
