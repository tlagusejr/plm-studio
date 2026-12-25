package studio.plm.pdm.shared

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.ViolationCode
import studio.plm.core.gate.GateTarget
import studio.plm.core.gate.GateTargetCandidate
import studio.plm.core.gate.GateTargetCheck
import studio.plm.core.gate.GateTargetInfo
import studio.plm.core.gate.GateTargetSource
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmReferenceReader
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.ReleaseItem

/** 게이트가 지정한 품목·BOM 개정. PDM 데이터는 읽고 잠그기만 하며 바꾸지 않는다. */
@Component
class PdmGateTargetSource(
    private val access: PdmAccess,
    private val scopes: PdmScopeRepository,
    private val members: PdmScopeMemberRepository,
    private val users: UserService,
    private val readers: ObjectProvider<PdmReferenceReader>,
    private val coordinator: PdmReleaseCoordinator,
    private val revisions: RevisionService,
) : GateTargetSource {
    override val module: String = ModuleCodes.PDM

    @Transactional(readOnly = true)
    override fun find(ref: ExternalArtifactRef, actor: Actor): GateTargetCandidate? {
        val revisionId = ref.revisionId ?: return null
        if (ref.module != module || ref.entityType !in TYPES || !EntityIds.isCanonical(ref.entityId) || !EntityIds.isCanonical(revisionId)) return null
        val found = readerFor(ref.entityType)?.find(ref.entityId, revisionId) ?: return null
        if (found.revisionId != revisionId || memberScopes(setOf(found.scopeId), actor).isEmpty()) return null
        val target = GateTarget(ref, found.scopeId)
        return GateTargetCandidate(target, problems(listOf(target))[ref])
    }

    @Transactional(readOnly = true)
    override fun memberScopes(scopeIds: Set<String>, actor: Actor): Set<String> =
        if (scopeIds.isEmpty() || !isActive(actor)) emptySet()
        else members.findAllByUserIdAndScopeIdIn(actor.userId, scopeIds).mapTo(mutableSetOf()) { it.scopeId }

    @Transactional(readOnly = true)
    override fun describe(targets: List<GateTarget>, actor: Actor): Map<ExternalArtifactRef, GateTargetInfo> {
        val readable = access.findReadable(targets.map { it.scopeId }.toSet(), actor).keys
        return targets.filter { it.scopeId in readable }.groupBy { it.scopeId }.flatMap { (scopeId, group) ->
            val found = coordinator.describe(scopeId, group.map { it.toItem() })
            group.mapNotNull { target ->
                found[target.ref.revisionId]?.let { target.ref to GateTargetInfo(it.number, it.name, it.revisionLabel, it.usage?.name) }
            }
        }.toMap()
    }

    @Transactional(readOnly = true)
    override fun describePinned(refs: Collection<ExternalArtifactRef>, actor: Actor): Map<ExternalArtifactRef, GateTargetInfo> =
        describe(scopeOf(refs.filter { it.revisionId != null }).map { (ref, scopeId) -> GateTarget(ref, scopeId) }, actor)

    @Transactional(readOnly = true)
    override fun readable(refs: Collection<ExternalArtifactRef>, actor: Actor): Set<ExternalArtifactRef> {
        val scopeOf = scopeOf(refs)
        val scopes = access.findReadable(scopeOf.values.toSet(), actor).keys
        return scopeOf.filterValues { it in scopes }.keys
    }

    @Transactional(readOnly = true)
    override fun problems(targets: List<GateTarget>): Map<ExternalArtifactRef, ViolationCode> =
        judge(targets) { type, ids -> revisions.findLatestReleased(module, type, ids) }

    @Transactional(propagation = Propagation.MANDATORY)
    override fun lock(targets: List<GateTarget>, actor: Actor): Map<ExternalArtifactRef, ViolationCode>? {
        if (targets.isEmpty()) return emptyMap()
        val scopeIds = lockScopes(targets)
        // 잠금을 기다리는 동안 멤버가 바뀌었을 수 있다. 앞서 읽은 스냅샷이 아니라 지금 커밋된 멤버로 다시 확인한다.
        if (!isActive(actor) || members.lockScopeIds(actor.userId, scopeIds).toSet() != scopeIds) return null
        return judgeLocked(targets)
    }

    @Transactional(propagation = Propagation.MANDATORY)
    override fun lockSealed(targets: List<GateTarget>, actor: Actor): GateTargetCheck {
        val scopeIds = lockScopes(targets)
        val problems = judgeLocked(targets)
        if (problems.isEmpty()) {
            LockedGateTargets.register(targets)
            return GateTargetCheck(problems, emptySet())
        }
        // 기다리는 동안 권한이 없어졌을 수 있으므로 상세를 알려도 되는지는 지금 커밋된 멤버로 정한다.
        val readable = when {
            !isActive(actor) -> emptySet()
            actor.isAdmin -> scopeIds
            else -> members.lockScopeIds(actor.userId, scopeIds).toSet()
        }
        return GateTargetCheck(problems, targets.filter { it.scopeId in readable && it.ref in problems }.mapTo(mutableSetOf()) { it.ref })
    }

    private fun lockScopes(targets: List<GateTarget>): Set<String> =
        targets.map { it.scopeId }.toSortedSet().also { if (it.isNotEmpty()) scopes.lockIds(it) }

    /** 범위를 잠근 뒤에 부른다. 마스터와 개정을 잠그고 그때 커밋된 값으로 판정한다. */
    private fun judgeLocked(targets: List<GateTarget>): Map<ExternalArtifactRef, ViolationCode> {
        targets.groupBy { it.scopeId }.toSortedMap().forEach { (scopeId, group) -> coordinator.lock(scopeId, group.map { it.toItem() }) }
        return judge(targets) { type, ids -> revisions.findLatestReleasedForUpdate(module, type, ids) }
    }

    /** 참조 → 소속 범위. 어느 범위인지 알 수 없는 참조는 빠진다. */
    private fun scopeOf(refs: Collection<ExternalArtifactRef>): Map<ExternalArtifactRef, String> =
        refs.filter { it.module == module }.groupBy { it.entityType }.flatMap { (type, group) ->
            val found = readerFor(type)?.findScopeIds(group.map { it.entityId }.toSet()).orEmpty()
            group.mapNotNull { ref -> found[ref.entityId]?.let { ref to it } }
        }.toMap()

    private fun judge(
        targets: List<GateTarget>,
        latestReleased: (type: String, ids: Set<String>) -> Map<String, RevisionView>,
    ): Map<ExternalArtifactRef, ViolationCode> {
        val latest = targets.groupBy { it.ref.entityType }.toSortedMap()
            .mapValues { (type, group) -> latestReleased(type, group.map { it.ref.entityId }.toSet()) }
        val found = revisions.findAll(targets.mapNotNull { it.ref.revisionId })
        return targets.mapNotNull { (ref, _) ->
            val revision = found[ref.revisionId]?.takeIf { it.ownerRef == ref }
            when {
                revision?.lifecycleState != LifecycleState.RELEASED -> ref to ViolationCode.COMPONENT_NOT_RELEASED
                latest.getValue(ref.entityType)[ref.entityId]?.id != revision.id -> ref to ViolationCode.REVISION_NOT_LATEST
                else -> null
            }
        }.toMap()
    }

    private fun readerFor(entityType: String) = readers.singleFor(entityType, "PdmReferenceReader") { it.entityType }

    private fun isActive(actor: Actor) = actor.userId in users.findActiveIds(listOf(actor.userId))

    private fun GateTarget.toItem() = ReleaseItem(ref.entityType, ref.entityId, null, requireNotNull(ref.revisionId))

    private companion object {
        val TYPES = setOf(PdmRefs.PART, PdmRefs.BOM)
    }
}
