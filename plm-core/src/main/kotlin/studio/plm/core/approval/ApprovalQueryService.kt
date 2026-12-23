package studio.plm.core.approval

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.user.Actor

enum class ApprovalBox { MINE, SENT }

data class ScopedApproval(val approval: ApprovalView, val scopeVersion: Long)

/** 공통 결재함 조회. scope 모듈의 [ApprovalScopeReader]가 허용한 항목만 돌려준다. */
@Service
class ApprovalQueryService(
    private val requests: ApprovalRequestRepository,
    private val steps: ApprovalStepRepository,
    private val scopeReaders: ObjectProvider<ApprovalScopeReader>,
) {
    /** MINE은 현재 내 차례인 대기 결재, SENT는 내가 올린 전체 결재다. */
    @Transactional(readOnly = true)
    fun list(box: ApprovalBox, actor: Actor): List<ScopedApproval> {
        val found = when (box) {
            ApprovalBox.MINE -> requests.findPendingFor(actor.userId)
            ApprovalBox.SENT -> requests.findAllByRequesterIdOrderBySubmittedAtDescIdDesc(actor.userId)
        }
        if (found.isEmpty()) return emptyList()
        val access = found.groupBy { it.scopeModule }.mapValues { (module, items) ->
            readerFor(module)?.readable(items.mapTo(mutableSetOf()) { it.scopeId }, actor).orEmpty()
        }
        val visible = found.filter { access[it.scopeModule]?.containsKey(it.scopeId) == true }
        if (visible.isEmpty()) return emptyList()
        val line = steps.findAllByRequestIdInOrderByRequestIdAscSeqAsc(visible.map { it.id }).groupBy { it.requestId }
        return visible.map {
            ScopedApproval(it.toView(line[it.id].orEmpty()), access.getValue(it.scopeModule).getValue(it.scopeId).version)
        }
    }

    /** scope를 읽을 수 있고, 결재 참여자이거나 scope 관리자(PM/ADMIN)여야 한다. */
    @Transactional(readOnly = true)
    fun get(approvalId: String, actor: Actor): ScopedApproval {
        val request = approvalId.takeIf(EntityIds::isCanonical)?.let { requests.findById(it).orElse(null) }
            ?: throw PlmException.notFound("결재 요청을 찾을 수 없습니다.")
        val reader = readerFor(request.scopeModule) ?: throw PlmException.notFound("결재 요청을 찾을 수 없습니다.")
        val access = reader.readable(setOf(request.scopeId), actor)[request.scopeId]
            ?: throw PlmException.forbidden("이 결재를 볼 권한이 없습니다.")
        val line = steps.findAllByRequestIdInOrderByRequestIdAscSeqAsc(listOf(request.id))
        val participant = request.requesterId == actor.userId || line.any { it.approverId == actor.userId }
        if (!participant && !access.manager && !actor.isAdmin) throw PlmException.forbidden("이 결재를 볼 권한이 없습니다.")
        return ScopedApproval(request.toView(line), access.version)
    }

    /** 대시보드 pendingMyCount와 같은 기준의 건수. */
    @Transactional(readOnly = true)
    fun countMine(actor: Actor): Int = list(ApprovalBox.MINE, actor).size

    /** 프로젝트 취소 등 scope 종료 전 검사. */
    @Transactional(readOnly = true)
    fun hasPending(scope: ScopeRef): Boolean =
        requests.existsByScopeModuleAndScopeIdAndStatus(scope.module, scope.id, ApprovalStatus.PENDING)

    /** 멤버 해제·역할 변경 전 검사. 아직 결정하지 않은 단계(대기·예정)를 모두 센다. */
    @Transactional(readOnly = true)
    fun hasUndecidedStep(scope: ScopeRef, approverId: String): Boolean =
        requests.countUndecidedSteps(scope.module, scope.id, approverId) > 0

    private fun readerFor(module: String): ApprovalScopeReader? {
        val matched = scopeReaders.orderedStream().filter { it.supports(module) }.toList()
        check(matched.size <= 1) { "모듈 $module 의 ApprovalScopeReader가 중복 등록됐습니다(${matched.size}개)." }
        return matched.singleOrNull()
    }
}
