package studio.plm.pdm.api.fake

import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.DeferredImportSelector
import org.springframework.context.annotation.Import
import org.springframework.core.type.AnnotationMetadata
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalTransitionContext
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.event.TransactionGuard
import studio.plm.core.user.Actor
import studio.plm.pdm.api.LockedPdmScope
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmApprovalSubject
import studio.plm.pdm.api.PdmOwnerChangeRule
import studio.plm.pdm.api.PdmReadScope
import studio.plm.pdm.api.PdmReference
import studio.plm.pdm.api.PdmReferenceReader
import studio.plm.pdm.api.PdmReleaseTarget
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/** 메모리 범위. 실제 DB 잠금을 흉내 내지 않으므로 경합 검증에는 쓰지 않는다. */
data class FakePdmScope(
    val id: String = UUID.randomUUID().toString(),
    val code: String = "FAKE-PDM",
    val ownerId: String,
    val members: Map<String, PdmRole>,
    val version: Long = 0,
    val inactiveUsers: Set<String> = emptySet(),
    val ownerChangeRule: PdmOwnerChangeRule = PdmOwnerChangeRule.MANAGER_AND_OWNER,
)

/** 권한·버전·확인 순서를 실제 계약과 같게 지키는 [PdmAccess] 대역. 롤백되면 버전도 되돌린다. */
class FakePdmAccess : PdmAccess {
    private val scopes = ConcurrentHashMap<String, FakePdmScope>()
    private val locked = ThreadLocal<String?>()

    fun put(scope: FakePdmScope): FakePdmScope = scope.also { scopes[it.id] = it }

    fun get(scopeId: String): FakePdmScope = scopes[scopeId] ?: throw PlmException.notFound("PDM 범위를 찾을 수 없습니다.")

    fun clear() = scopes.clear()

    override fun requireRead(scopeId: String, actor: Actor): PdmReadScope =
        get(scopeId).readableBy(actor) ?: throw PlmException.forbidden("이 PDM 범위를 볼 권한이 없습니다.")

    override fun findReadable(scopeIds: Set<String>, actor: Actor): Map<String, PdmReadScope> =
        scopeIds.mapNotNull { scopes[it]?.readableBy(actor) }.associateBy { it.scopeId }

    override fun lockForWrite(scopeId: String, actor: Actor, expectedVersion: Long, authorize: (LockedPdmScope) -> Unit): LockedPdmScope {
        TransactionGuard.requireActive("lockForWrite")
        val scope = get(scopeId)
        val role = scope.members[actor.userId]?.takeIf { actor.userId !in scope.inactiveUsers }
            ?: throw PlmException.forbidden("이 PDM 범위의 활성 멤버가 아닙니다.")
        val result = LockedPdmScope(scope.id, scope.ownerId, role, scope.version, scope.ownerChangeRule)
        authorize(result)
        if (scope.version != expectedVersion) throw PlmException.staleVersion()
        check(locked.get() == null) { "한 트랜잭션에서 같은 PDM 범위를 두 번 잠글 수 없습니다." }
        locked.set(scopeId)
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                override fun beforeCommit(readOnly: Boolean) =
                    check(locked.get() == null) { "lockForWrite 뒤에 finishWrite를 호출하지 않아 커밋할 수 없습니다." }

                override fun afterCompletion(status: Int) = locked.remove()
            },
        )
        return result
    }

    override fun finishWrite(scopeId: String): Long {
        TransactionGuard.requireActive("finishWrite")
        check(locked.get() == scopeId) { "finishWrite는 lockForWrite 뒤에 한 번만 호출합니다." }
        locked.remove()
        val before = get(scopeId)
        scopes[scopeId] = before.copy(version = before.version + 1)
        onCompletion { committed -> if (!committed) scopes[scopeId] = before }
        return before.version + 1
    }

    override fun requireApprovers(scopeId: String, approverIds: List<String>) {
        val scope = get(scopeId)
        val violations = approverIds.distinct()
            .filterNot { scope.members[it] == PdmRole.APPROVER && it !in scope.inactiveUsers }
            .map { Violation(ViolationCode.APPROVER_NOT_ELIGIBLE, "이 범위의 활성 결재자가 아닙니다.", "approverIds", it) }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("결재자를 확인하세요.", *violations.toTypedArray())
    }

    private fun FakePdmScope.readableBy(actor: Actor): PdmReadScope? {
        val role = members[actor.userId]
        if ((role == null && !actor.isAdmin) || actor.userId in inactiveUsers) return null
        return PdmReadScope(id, code, code, ownerId, role, version, ownerChangeRule)
    }

    private fun onCompletion(action: (Boolean) -> Unit) {
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                override fun afterCompletion(status: Int) = action(status == TransactionSynchronization.STATUS_COMMITTED)
            },
        )
    }
}

/**
 * 상대 기능의 릴리스 대상 대역. B는 PART·BOM에, A의 통합 확인에는 DOCUMENT에 쓴다. 자동 등록되지 않는다.
 *
 * 마스터 잠금은 [lockCalls]에만 기록한다. core_revision의 잠금과 상태 전이는 실제 코디네이터가 처리하므로 테스트는 core RevisionService로 개정을 만든 뒤 [put]한다.
 */
class FakeReleaseTarget(override val entityType: String) : PdmReleaseTarget {
    private val infos = ConcurrentHashMap<String, Pair<String, ReleaseRevisionInfo>>()
    val lockCalls = CopyOnWriteArrayList<List<String>>()

    /** validate가 돌려줄 위반. 테스트가 최종 승인 직전 조건을 깨뜨릴 때 쓴다. */
    val violations = CopyOnWriteArrayList<Violation>()

    fun put(scopeId: String, info: ReleaseRevisionInfo): ReleaseRevisionInfo {
        require(info.entityType == entityType)
        return info.also { infos[it.revisionId] = scopeId to it }
    }

    fun clear() {
        infos.clear()
        lockCalls.clear()
        violations.clear()
    }

    override fun lockAll(scopeId: String, entityIds: List<String>) {
        TransactionGuard.requireActive("lockAll")
        lockCalls += entityIds
        val known = infos.values.filter { it.first == scopeId }.map { it.second.entityId }.toSet()
        if (!known.containsAll(entityIds)) throw PlmException.notFound("릴리스 대상을 찾을 수 없습니다.")
    }

    override fun describe(scopeId: String, revisionIds: Set<String>): Map<String, ReleaseRevisionInfo> =
        revisionIds.mapNotNull { infos[it] }.filter { it.first == scopeId }.associate { it.second.revisionId to it.second }

    override fun validate(scopeId: String, items: List<ReleaseItem>, plannedRevisionIds: Set<String>): List<Violation> = violations.toList()
}

/** 콜백과 잠금 순서를 기록하는 결재 대상 대역. 릴리스 대상 행은 잠그지 않으므로 SQL 잠금 순서 검증에는 쓰지 않는다. 자동 등록되지 않는다. */
class RecordingPdmApprovalSubject(override val entityType: String) : PdmApprovalSubject {
    val calls = CopyOnWriteArrayList<String>()

    override fun lockForDecision(scope: LockedPdmScope, approvalId: String, subject: ExternalArtifactRef, decision: ApprovalDecision) {
        calls += "lock:$decision"
    }

    override fun onSubmitted(context: ApprovalTransitionContext) = record("submitted")
    override fun onApproved(context: ApprovalTransitionContext) = record("approved")
    override fun onRejected(context: ApprovalTransitionContext) = record("rejected")
    override fun onWithdrawn(context: ApprovalTransitionContext) = record("withdrawn")

    private fun record(name: String) {
        calls += name
    }
}

/** 고정 개정 부재를 최신본으로 대체하지 않는 참조 해석 대역. 자동 등록되지 않는다. */
class FakeReferenceReader(override val entityType: String) : PdmReferenceReader {
    private val latest = ConcurrentHashMap<String, PdmReference>()
    private val pinned = ConcurrentHashMap<Pair<String, String>, PdmReference>()

    /** 마지막으로 넣은 개정이 최신이다. */
    fun put(entityId: String, reference: PdmReference) {
        latest[entityId] = reference
        reference.revisionId?.let { pinned[entityId to it] = reference }
    }

    override fun find(entityId: String, revisionId: String?): PdmReference? =
        if (revisionId == null) latest[entityId] else pinned[entityId to revisionId]
}

/**
 * [PdmAccess] 대역을 명시적으로 켠다. 실제 빈이 있으면 빠진다. 컴포넌트 스캔으로는 등록되지 않는다.
 *
 * 앱 통합 테스트(it.pdm)와 운영 구성에서는 쓰지 않는다.
 */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@Import(PdmFakesImportSelector::class)
annotation class EnablePdmPortFakes

class PdmFakesImportSelector : DeferredImportSelector {
    override fun selectImports(importingClassMetadata: AnnotationMetadata): Array<String> = arrayOf(PdmPortFakesConfiguration::class.java.name)
}

@TestConfiguration(proxyBeanMethods = false)
class PdmPortFakesConfiguration {
    @Bean
    @ConditionalOnMissingBean(PdmAccess::class)
    fun fakePdmAccess() = FakePdmAccess()
}
