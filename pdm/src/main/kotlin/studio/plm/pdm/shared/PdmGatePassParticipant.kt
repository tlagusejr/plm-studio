package studio.plm.pdm.shared

import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.common.ModuleCodes
import studio.plm.core.gate.GatePassContext
import studio.plm.core.gate.GatePassParticipant
import studio.plm.core.gate.GateTarget

/**
 * 확인을 마친 PDM 개정을 게이트 기준선에 더한다. core의 기준선 저장보다 먼저 실행된다.
 *
 * 결재 요청이 이미 잠긴 뒤라 여기서는 잠그지 않는다. [PdmGateTargetSource.lockSealed]로 잠근 목록과 다르면 전체를 되돌린다.
 */
@Component
@Order(Ordered.LOWEST_PRECEDENCE - 1)
class PdmGatePassParticipant : GatePassParticipant {
    @Transactional(propagation = Propagation.MANDATORY)
    override fun participate(context: GatePassContext): GatePassContext {
        val targets = context.targets.filter { it.ref.module == ModuleCodes.PDM }
        check(targets.size == targets.toSet().size && targets.toSet() == LockedGateTargets.current()) {
            "이 트랜잭션에서 잠그고 확인한 PDM 대상과 기준선에 더할 대상이 다릅니다."
        }
        return if (targets.isEmpty()) context else context.withAdditionalRevisionRefs(targets.map { it.ref })
    }
}

/** 지금 트랜잭션에서 잠그고 확인한 대상. 트랜잭션에 묶여 있어 끝나면 함께 사라진다. */
internal class LockedGateTargets private constructor(private val targets: Set<GateTarget>) : TransactionSynchronization {
    companion object {
        fun register(targets: Collection<GateTarget>) =
            TransactionSynchronizationManager.registerSynchronization(LockedGateTargets(targets.toSet()))

        fun current(): Set<GateTarget> = TransactionSynchronizationManager.getSynchronizations()
            .filterIsInstance<LockedGateTargets>().flatMapTo(mutableSetOf()) { it.targets }
    }
}
