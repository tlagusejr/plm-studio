package studio.plm.pdm.shared

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EntityManager
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import jakarta.persistence.Transient
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.core.user.UserWorkRow
import studio.plm.pdm.api.LockedPdmScope
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmOwnerChangeRule
import studio.plm.pdm.api.PdmReadScope
import studio.plm.pdm.api.PdmRole

@Entity
@Table(name = "pdm_scope")
class PdmScope(
    @Column(name = "code", nullable = false, length = 64, updatable = false)
    val code: String,
    @Column(name = "name", nullable = false, length = 200)
    val name: String,
    ownerId: String,
) : VersionedEntity() {
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String = ownerId
        internal set

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "owner_change_rule", nullable = false, length = 32)
    var ownerChangeRule: PdmOwnerChangeRule = PdmOwnerChangeRule.MANAGER_AND_OWNER
        internal set

    @Column(name = "change_seq", nullable = false)
    var changeSeq: Long = 0
        protected set

    /** 이 트랜잭션에서 잠근 버전. finishWrite의 누락·중복 호출을 막는다. */
    @Transient
    internal var lockedVersion: Long? = null

    internal fun touch() {
        changeSeq++
    }

    internal fun readScope(role: PdmRole?) = PdmReadScope(id, code, name, ownerId, role, version!!, ownerChangeRule)
}

@Entity
@Table(name = "pdm_scope_member")
class PdmScopeMember(
    @Column(name = "scope_id", nullable = false, length = 36, updatable = false)
    val scopeId: String,
    @Column(name = "user_id", nullable = false, length = 36, updatable = false)
    val userId: String,
    role: PdmRole,
) : VersionedEntity() {
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "member_role", nullable = false, length = 16)
    var role: PdmRole = role
        internal set
}

interface PdmScopeRepository : JpaRepository<PdmScope, String> {
    fun existsByCode(code: String): Boolean
    fun findByCode(code: String): PdmScope?
    fun findAllByOrderByCode(): List<PdmScope>

    /** [userId] 말고는 활성 MANAGER가 없는 범위. */
    @Query(
        """
        select count(s) from PdmScope s, PdmScopeMember m
        where m.scopeId = s.id and m.userId = :userId and m.role = studio.plm.pdm.api.PdmRole.MANAGER
          and not exists (
            select 1 from PdmScopeMember x, CoreUser u
            where x.userId = u.id and x.scopeId = s.id and x.userId <> :userId
              and x.role = studio.plm.pdm.api.PdmRole.MANAGER and u.active = true
          )
        """,
    )
    fun countSolelyManaged(userId: String): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(s.id, s.id, s.name, s.code) from PdmScope s, PdmScopeMember m
        where m.scopeId = s.id and m.userId = :userId and m.role = studio.plm.pdm.api.PdmRole.MANAGER
          and not exists (
            select 1 from PdmScopeMember x, CoreUser u
            where x.userId = u.id and x.scopeId = s.id and x.userId <> :userId
              and x.role = studio.plm.pdm.api.PdmRole.MANAGER and u.active = true
          )
        order by s.code
        """,
    )
    fun findSolelyManaged(userId: String, limit: Limit): List<UserWorkRow>

    fun countByOwnerId(ownerId: String): Long

    @Query("select new studio.plm.core.user.UserWorkRow(s.id, s.id, s.name, s.code) from PdmScope s where s.ownerId = :ownerId order by s.code")
    fun findOwned(ownerId: String, limit: Limit): List<UserWorkRow>

    /**
     * 범위 행을 ID 오름차순으로 잠근다. 값을 바꾸지 않는 게이트 검증 전용이며 범위 쓰기는 [PdmAccess.lockForWrite]만 쓴다.
     *
     * 엔티티로 읽지 않는다. 이미 읽어 둔 범위의 버전이 기다리는 사이에 올랐어도 버전 충돌로 끝나지 않는다.
     */
    @Query(nativeQuery = true, value = "select id from pdm_scope where id in (:ids) order by id for update")
    fun lockIds(ids: Collection<String>): List<String>
}

interface PdmScopeMemberRepository : JpaRepository<PdmScopeMember, String> {
    fun findByScopeIdAndUserId(scopeId: String, userId: String): PdmScopeMember?
    fun findAllByScopeId(scopeId: String): List<PdmScopeMember>
    fun findAllByUserId(userId: String): List<PdmScopeMember>
    fun findAllByUserIdAndScopeIdIn(userId: String, scopeIds: Set<String>): List<PdmScopeMember>

    /** 지금 커밋된 값으로 이 사용자가 멤버인 범위를 고른다. 범위 루트를 잠근 뒤 부른다. */
    @Query(nativeQuery = true, value = "select scope_id from pdm_scope_member where user_id = :userId and scope_id in (:scopeIds) order by scope_id for update")
    fun lockScopeIds(userId: String, scopeIds: Collection<String>): List<String>
}

@Service
@Transactional(readOnly = true)
class PdmAccessService(
    private val em: EntityManager,
    private val scopes: PdmScopeRepository,
    private val members: PdmScopeMemberRepository,
    private val users: UserService,
) : PdmAccess {
    override fun requireRead(scopeId: String, actor: Actor): PdmReadScope {
        if (!EntityIds.isCanonical(scopeId)) throw notFound()
        val scope = scopes.findById(scopeId).orElseThrow { notFound() }
        val role = members.findByScopeIdAndUserId(scopeId, actor.userId)?.role
        if ((role == null && !actor.isAdmin) || !isActive(actor)) throw PlmException.forbidden("이 PDM 범위를 볼 권한이 없습니다.")
        return scope.readScope(role)
    }

    override fun findReadable(scopeIds: Set<String>, actor: Actor): Map<String, PdmReadScope> {
        if (scopeIds.isEmpty() || !isActive(actor)) return emptyMap()
        val roles = members.findAllByUserIdAndScopeIdIn(actor.userId, scopeIds).associate { it.scopeId to it.role }
        return scopes.findAllById(if (actor.isAdmin) scopeIds else roles.keys).associate { it.id to it.readScope(roles[it.id]) }
    }

    @Transactional(propagation = Propagation.MANDATORY)
    override fun lockForWrite(
        scopeId: String,
        actor: Actor,
        expectedVersion: Long,
        authorize: (LockedPdmScope) -> Unit,
    ): LockedPdmScope {
        if (!EntityIds.isCanonical(scopeId)) throw notFound()
        val scope = em.find(PdmScope::class.java, scopeId, LockModeType.PESSIMISTIC_WRITE, mapOf("jakarta.persistence.lock.timeout" to 5000))
            ?: throw notFound()
        val role = members.findByScopeIdAndUserId(scopeId, actor.userId)?.role
        if (role == null || !isActive(actor)) throw PlmException.forbidden("이 PDM 범위의 활성 멤버가 아닙니다.")
        val locked = LockedPdmScope(scope.id, scope.ownerId, role, scope.version!!, scope.ownerChangeRule)
        authorize(locked)
        if (locked.version != expectedVersion) throw PlmException.staleVersion()
        check(scope.lockedVersion == null) { "한 트랜잭션에서 같은 PDM 범위를 두 번 잠글 수 없습니다." }
        scope.lockedVersion = locked.version
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                // 여기서 던지면 커밋 대신 전체가 롤백된다. 버전을 올리지 않은 변경이 남지 않는다.
                override fun beforeCommit(readOnly: Boolean) =
                    check(scope.lockedVersion == null) { "lockForWrite 뒤에 finishWrite를 호출하지 않아 커밋할 수 없습니다." }
            },
        )
        return locked
    }

    @Transactional(propagation = Propagation.MANDATORY)
    override fun finishWrite(scopeId: String): Long {
        val scope = em.find(PdmScope::class.java, scopeId) ?: throw notFound()
        val before = checkNotNull(scope.lockedVersion) { "finishWrite는 lockForWrite 뒤에 한 번만 호출합니다." }
        scope.touch()
        em.flush()
        scope.lockedVersion = null
        return checkNotNull(scope.version).also { check(it == before + 1) { "범위 버전은 쓰기당 1만 올라야 합니다." } }
    }

    override fun requireApprovers(scopeId: String, approverIds: List<String>) {
        val eligible = members.findAllByScopeId(scopeId).filter { it.role == PdmRole.APPROVER }.map { it.userId }.toSet() intersect
            users.findActiveIds(approverIds.filter(EntityIds::isCanonical))
        val violations = approverIds.distinct().filterNot { it in eligible }.map {
            Violation(ViolationCode.APPROVER_NOT_ELIGIBLE, "이 범위의 활성 결재자가 아닙니다.", "approverIds", it)
        }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("결재자를 확인하세요.", *violations.toTypedArray())
    }

    private fun isActive(actor: Actor) = actor.userId in users.findActiveIds(listOf(actor.userId))

    private fun notFound() = PlmException.notFound("PDM 범위를 찾을 수 없습니다.")
}
