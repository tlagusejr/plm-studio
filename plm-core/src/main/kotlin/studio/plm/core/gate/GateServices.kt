package studio.plm.core.gate

import org.springframework.beans.factory.ObjectProvider
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.event.DomainEventPublisher
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.time.nowUtc
import java.time.Clock
import java.util.UUID

/** 등록된 모든 검증 훅의 위반을 모은다. 훅이 없으면 빈 목록이다. */
@Service
class GateVerificationService(private val hooks: ObjectProvider<GateVerificationHook>) {
    fun verify(context: GateContext): List<Violation> = hooks.orderedStream().toList().flatMap { it.verify(context) }
}

/**
 * core_baseline과 core_baseline_item을 저장하는 유일한 주체.
 *
 * 전달된 참조가 실제 RELEASED 리비전이고 소유 객체가 일치하는지 다시 확인한 뒤 스냅샷 한 건을 만든다.
 */
@Component
@Order(Ordered.LOWEST_PRECEDENCE)
class BaselineGatePassParticipant(
    private val baselines: CoreBaselineRepository,
    private val items: CoreBaselineItemRepository,
    private val revisions: RevisionService,
    private val clock: Clock,
) : GatePassParticipant {

    @Transactional(propagation = Propagation.MANDATORY)
    override fun participate(context: GatePassContext): GatePassContext {
        verifyReleased(context.revisionRefs)
        val baseline = baselines.saveAndFlush(
            CoreBaseline(
                scope = context.scope,
                label = labelOf(context.stage, context.gateId),
                createdBy = context.actorId,
                createdAt = clock.nowUtc(),
            ),
        )
        items.saveAllAndFlush(
            context.revisionRefs.map { ref ->
                CoreBaselineItem(
                    CoreBaselineItemId(baseline.id, ref.module, ref.entityType, ref.entityId),
                    requireNotNull(ref.revisionId),
                )
            },
        )
        return context.withBaseline(baseline.id)
    }

    private fun verifyReleased(refs: List<ExternalArtifactRef>) {
        if (refs.isEmpty()) {
            throw PlmException.gateBlocked(
                listOf(Violation(ViolationCode.REQUIRED_DELIVERABLE_MISSING, "고정할 승인 리비전이 없습니다.")),
            )
        }
        val found = revisions.findAll(refs.mapNotNull { it.revisionId })
        val duplicated = refs.groupingBy { it.withoutRevision() }.eachCount().filterValues { it > 1 }.keys
        val violations = buildList {
            duplicated.forEach { add(Violation(ViolationCode.EVIDENCE_CHANGED, "같은 객체가 두 번 포함됐습니다.", entityId = it.entityId)) }
            refs.forEach { ref ->
                val revision = ref.revisionId?.let(found::get)
                when {
                    revision == null || revision.ownerRef.withoutRevision() != ref.withoutRevision() ->
                        add(Violation(ViolationCode.EVIDENCE_CHANGED, "리비전과 소유 객체가 일치하지 않습니다.", entityId = ref.entityId))
                    revision.lifecycleState != LifecycleState.RELEASED ->
                        add(Violation(ViolationCode.DELIVERABLE_NOT_APPROVED, "승인되지 않은 리비전입니다.", entityId = ref.entityId))
                }
            }
        }
        if (violations.isNotEmpty()) throw PlmException.gateBlocked(violations)
    }

    companion object {
        /** UNIQUE(scope, label)와 함께 게이트당 Baseline 한 건을 보장한다. */
        fun labelOf(stage: String, gateId: String) = "GATE:$stage:$gateId"
    }
}

/** 게이트 최종 승인 핸들러(W2)가 호출하는 참여자 체인 실행기. */
@Service
class GatePassChain(private val participants: ObjectProvider<GatePassParticipant>) {

    /** 참여자를 순서대로 실행한다. 호출자는 반환된 baselineId를 pms_gate에 연결만 한다. */
    @Transactional(propagation = Propagation.MANDATORY)
    fun pass(context: GatePassContext): GatePassResult {
        val result = participants.orderedStream().toList().fold(context) { current, participant -> participant.participate(current) }
        val baselineId = checkNotNull(result.baselineId) { "기본 Baseline 참여자가 실행되지 않았습니다." }
        return GatePassResult(baselineId, result.revisionRefs)
    }
}

/** 게이트를 PASSED로 바꾸고 baselineId를 연결한 뒤 호출한다. 활성 트랜잭션이 없으면 즉시 실패한다. */
@Component
class GatePassedEventPublisher(private val events: DomainEventPublisher, private val clock: Clock) {
    fun publish(projectId: String, gateId: String, result: GatePassResult, actorId: String): GatePassedEvent {
        val event = GatePassedEvent(
            eventId = UUID.randomUUID().toString(),
            projectId = projectId,
            gateId = gateId,
            baselineId = result.baselineId,
            revisionRefs = result.revisionRefs,
            actorId = actorId,
            occurredAt = clock.nowUtc(),
        )
        events.publish(event)
        return event
    }
}

/** Baseline 조회. */
@Service
class BaselineQueryService(private val baselines: CoreBaselineRepository, private val items: CoreBaselineItemRepository) {
    @Transactional(readOnly = true)
    fun find(baselineId: String): BaselineView? = baselines.findById(baselineId)?.let { baseline ->
        BaselineView(
            id = baseline.id,
            scopeRef = ScopeRef(baseline.scopeModule, baseline.scopeId),
            label = baseline.label,
            createdBy = baseline.createdBy,
            createdAt = baseline.createdAt,
            items = items.findAllByIdBaselineId(baseline.id).map { it.toRef() }.sortedBy { "${it.module}/${it.entityType}/${it.entityId}" },
        )
    }

    @Transactional(readOnly = true)
    fun count(scope: ScopeRef): Long = baselines.countByScopeModuleAndScopeId(scope.module, scope.id)
}
