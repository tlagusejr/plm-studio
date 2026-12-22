package studio.plm.pdm.shared

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Component
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalDecisionCommand
import studio.plm.core.approval.ApprovalDecisionHandler
import studio.plm.core.approval.ApprovalDecisionResult
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.ApprovalRequest
import studio.plm.core.approval.ApprovalRequestRepository
import studio.plm.core.approval.ApprovalScopeAccess
import studio.plm.core.approval.ApprovalScopeReader
import studio.plm.core.approval.ApprovalStatus
import studio.plm.core.approval.ApprovalStepRepository
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmApprovalSubject
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.requireEditor

/** 공통 결재함에 PDM 범위의 접근 권한과 scopeVersion을 제공한다. */
@Component
class PdmApprovalScopeReader(private val access: PdmAccess) : ApprovalScopeReader {
    override fun supports(scopeModule: String): Boolean = scopeModule == ModuleCodes.PDM

    override fun readable(scopeIds: Set<String>, actor: Actor): Map<String, ApprovalScopeAccess> =
        access.findReadable(scopeIds, actor).mapValues { (id, scope) ->
            ApprovalScopeAccess(id, scope.version, manager = actor.isAdmin || scope.role == PdmRole.MANAGER)
        }
}

/**
 * PDM 결재 결정의 유일한 진입점. 유형별 처리는 [PdmApprovalSubject]로 넘긴다.
 *
 * 잠금 순서: pdm_scope → (유형, ID) 순 대상 마스터와 개정 → core_approval_request → core_approval_step → 종속 행.
 */
@Service
class PdmApprovalDecisionHandler(
    private val access: PdmAccess,
    private val requests: ApprovalRequestRepository,
    private val steps: ApprovalStepRepository,
    private val engine: ApprovalEngine,
    private val subjects: ObjectProvider<PdmApprovalSubject>,
) : ApprovalDecisionHandler {
    override fun supports(scopeModule: String): Boolean = scopeModule == ModuleCodes.PDM

    @Transactional
    override fun decide(command: ApprovalDecisionCommand): ApprovalDecisionResult = with(command) {
        lateinit var request: ApprovalRequest
        val locked = access.lockForWrite(scope.id, actor, expectedVersion) { member ->
            request = requests.findById(approvalId).orElse(null)
                ?.takeIf { it.scopeRef == scope && it.subjectModule == ModuleCodes.PDM }
                ?: throw PlmException.notFound("결재 요청을 찾을 수 없습니다.")
            if (decision == ApprovalDecision.WITHDRAW) {
                if (request.requesterId != actor.userId) throw PlmException.forbidden("상신자만 결재를 회수할 수 있습니다.")
                // 회수는 대상을 다시 편집 가능하게 열므로 상신 뒤 편집 권한을 잃었으면 거부한다. 대기 여부는 버전 확인 뒤 대상과 엔진이 판정한다.
                member.requireEditor()
            } else {
                val line = steps.findAllByRequestIdInOrderByRequestIdAscSeqAsc(listOf(approvalId))
                if (member.role != PdmRole.APPROVER || line.none { it.approverId == actor.userId }) throw PlmException.forbidden("이 결재의 결재자가 아닙니다.")
                // 범위 루트를 잠근 뒤라 순번이 더 바뀌지 않는다. 끝난 결재는 버전과 전이로 판정하고, 엔진이 요청을 잠근 뒤 다시 확인한다.
                if (request.status == ApprovalStatus.PENDING && line.single { it.seq == request.currentSeq }.approverId != actor.userId) {
                    throw PlmException.forbidden("현재 결재 순번이 아닙니다.")
                }
            }
        }
        subjectFor(request.subjectType).lockForDecision(locked, approvalId, request.subjectRef, decision)
        val view = engine.decide(approvalId, scope, decision, actor, comment)
        ApprovalDecisionResult(scope, access.finishWrite(scope.id), view)
    }

    private fun subjectFor(entityType: String): PdmApprovalSubject =
        subjects.singleFor(entityType, "PdmApprovalSubject") { it.entityType }
            ?: error("PDM 결재 대상 $entityType 의 PdmApprovalSubject가 없습니다.")
}

/** 유형별 빈 선택의 단일 규칙. 중복 등록은 조립 오류로 거부하고, 미등록은 null로 돌려준다. */
internal fun <T : Any> ObjectProvider<T>.singleFor(entityType: String, spi: String, typeOf: (T) -> String): T? {
    val matched = orderedStream().filter { typeOf(it) == entityType }.toList()
    check(matched.size <= 1) { "PDM 유형 $entityType 의 $spi 가 중복 등록됐습니다(${matched.size}개)." }
    return matched.singleOrNull()
}
