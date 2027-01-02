package studio.plm.pdm.shared

import org.springframework.beans.factory.ObjectProvider
import org.springframework.core.annotation.Order
import org.springframework.http.HttpStatus
import org.springframework.stereotype.Component
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.DeleteMapping
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.approval.ApprovalQueryService
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.AuditView
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pdm.api.LockedPdmScope
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmDeletedResult
import studio.plm.pdm.api.PdmDemoContributor
import studio.plm.pdm.api.PdmDemoFixtures
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmMemberPut
import studio.plm.pdm.api.PdmMemberView
import studio.plm.pdm.api.PdmMembershipGuard
import studio.plm.pdm.api.PdmNumbers
import studio.plm.pdm.api.PdmOwnerChangeRule
import studio.plm.pdm.api.PdmOwnerChangeRulePut
import studio.plm.pdm.api.PdmReadScope
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.PdmScopeCreate
import studio.plm.pdm.api.PdmScopeList
import studio.plm.pdm.api.PdmScopeView
import studio.plm.pdm.api.PdmWriteResponse

/** PDM 범위와 멤버. 범위는 생성자가 소유 MANAGER가 되며 PMS 프로젝트와 연결하지 않는다. */
@Service
class PdmScopeService(
    private val access: PdmAccess,
    private val scopes: PdmScopeRepository,
    private val members: PdmScopeMemberRepository,
    private val users: UserService,
    private val approvals: ApprovalQueryService,
    private val audit: AuditLogService,
    private val guards: ObjectProvider<PdmMembershipGuard>,
    private val policies: PdmPolicies,
) {
    @Transactional(readOnly = true)
    fun list(actor: Actor): PdmScopeList {
        val ids = if (actor.isAdmin) scopes.findAll().map { it.id } else members.findAllByUserId(actor.userId).map { it.scopeId }
        return PdmScopeList(access.findReadable(ids.toSet(), actor).values.sortedBy { it.code }.map { it.toView() })
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, actor: Actor): PdmScopeView = access.requireRead(scopeId, actor).toView()

    @Transactional
    fun create(actor: Actor, input: PdmScopeCreate): PdmScopeView {
        val code = PdmNumbers.normalize(input.code, "code")
        val name = input.name.trim()
        if (name.isEmpty() || name.length > 200) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "name", "이름은 1~200자입니다.")
        }
        if (scopes.existsByCode(code)) throw PlmException.duplicate("이미 사용 중인 PDM 범위 코드입니다.")
        val scope = scopes.saveAndFlush(PdmScope(code, name, actor.userId))
        members.saveAndFlush(PdmScopeMember(scope.id, actor.userId, PdmRole.MANAGER))
        audit.record(actor.userId, PdmRefs.scope(scope.id), PdmRefs.ref(PdmRefs.SCOPE, scope.id), "PDM_SCOPE_CREATED", afterState = code)
        return scope.readScope(PdmRole.MANAGER).toView()
    }

    @Transactional(readOnly = true)
    fun members(scopeId: String, actor: Actor): PdmItemsResponse<PdmMemberView> {
        val scope = access.requireRead(scopeId, actor)
        val found = members.findAllByScopeId(scopeId)
        val views = users.findViews(found.map { it.userId })
        return PdmItemsResponse(
            scope.version,
            found.map { PdmMemberView(it.userId, views.getValue(it.userId).displayName, it.role) }.sortedWith(compareBy({ it.displayName }, { it.userId })),
        )
    }

    /** 같은 역할 저장도 범위 버전은 올리지만 감사는 남기지 않는다. */
    @Transactional
    fun putMember(scopeId: String, userId: String, role: PdmRole, actor: Actor, expected: Long): PdmWriteResponse<PdmMemberView> {
        val scope = access.lockForWrite(scopeId, actor, expected) { it.requireManager() }
        if (!EntityIds.isCanonical(userId) || userId !in users.findActiveIds(listOf(userId))) {
            throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, "userId", "활성 사용자가 아닙니다.")
        }
        val existing = members.findByScopeIdAndUserId(scopeId, userId)
        val before = existing?.role
        if (before != role) {
            if (existing == null) {
                members.saveAndFlush(PdmScopeMember(scopeId, userId, role))
            } else {
                requireReleasable(scope.ownerId, existing, keepsEditing = role.canEdit)
                existing.role = role
            }
            audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.MEMBER, userId), "PDM_MEMBER_PUT", before?.name, role.name)
        }
        val view = PdmMemberView(userId, users.findViews(listOf(userId)).getValue(userId).displayName, role)
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), view)
    }

    @Transactional
    fun deleteMember(scopeId: String, userId: String, actor: Actor, expected: Long): PdmWriteResponse<PdmDeletedResult> {
        lateinit var member: PdmScopeMember
        val scope = access.lockForWrite(scopeId, actor, expected) {
            member = EntityIds.findCanonical(userId) { id -> members.findByScopeIdAndUserId(scopeId, id) }
                ?: throw PlmException.notFound("멤버를 찾을 수 없습니다.")
            it.requireManager()
        }
        requireReleasable(scope.ownerId, member, keepsEditing = false)
        members.delete(member)
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.MEMBER, member.userId), "PDM_MEMBER_REMOVED", member.role.name)
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), PdmDeletedResult(member.userId))
    }

    /** 같은 값 저장도 범위 버전은 올리지만 감사는 남기지 않는다. */
    @Transactional
    fun putOwnerChangeRule(scopeId: String, rule: PdmOwnerChangeRule, actor: Actor, expected: Long): PdmWriteResponse<PdmScopeView> {
        val locked = access.lockForWrite(scopeId, actor, expected) { it.requireManager() }
        val scope = scopes.findById(scopeId).orElseThrow { PlmException.notFound("PDM 범위를 찾을 수 없습니다.") }
        if (locked.ownerChangeRule != rule) {
            scope.ownerChangeRule = rule
            audit.record(
                actor.userId,
                PdmRefs.scope(scopeId),
                PdmRefs.ref(PdmRefs.SCOPE, scopeId),
                "PDM_OWNER_CHANGE_RULE_CHANGED",
                beforeState = locked.ownerChangeRule.name,
                afterState = rule.name,
            )
        }
        // 값을 대입한 뒤에는 조회를 넣지 않는다. 중간에 flush되면 버전이 2 오른다.
        access.finishWrite(scopeId)
        val view = scope.readScope(locked.role).toView()
        return PdmWriteResponse(scopeId, view.scopeVersion, view)
    }

    @Transactional(readOnly = true)
    fun audit(scopeId: String, actor: Actor): PdmItemsResponse<AuditView> =
        PdmItemsResponse(access.requireRead(scopeId, actor).version, audit.list(PdmRefs.scope(scopeId)))

    private fun LockedPdmScope.requireManager() {
        if (role != PdmRole.MANAGER) throw PlmException.forbidden()
    }

    /** 요청 문자열이 아니라 DB에서 읽은 멤버의 ID로 비교한다. 대소문자를 구분하지 않는 DB에서도 소유자 보호가 풀리지 않는다. */
    private fun requireReleasable(ownerId: String, member: PdmScopeMember, keepsEditing: Boolean) {
        val scopeId = member.scopeId
        val userId = member.userId
        val violations = buildList {
            if (userId == ownerId) add(Violation(ViolationCode.OWNER_ROLE_FIXED, "범위 소유자는 항상 MANAGER입니다.", "userId", userId))
            if (approvals.hasUndecidedStep(PdmRefs.scope(scopeId), userId)) {
                add(Violation(ViolationCode.MEMBER_PENDING_APPROVER, "처리하지 않은 결재가 있습니다.", "userId", userId))
            }
            if (!keepsEditing) guards.orderedStream().forEach { addAll(it.blockers(scopeId, userId)) }
        }
        if (violations.isNotEmpty()) throw PlmException(ErrorCode.REFERENCE_IN_USE, "멤버의 남은 업무를 먼저 정리하세요.", violations)
    }

    private fun PdmReadScope.toView() = PdmScopeView(scopeId, code, name, ownerId, role, version, ownerChangeRule, policies.forCode(code))
}

@RestController
@RequestMapping("/api/v1/pdm/scopes")
class PdmScopeController(private val service: PdmScopeService) {
    @GetMapping
    fun list(actor: Actor) = service.list(actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(actor: Actor, @RequestBody input: PdmScopeCreate) = service.create(actor, input)

    @GetMapping("/{scopeId}")
    fun detail(@PathVariable scopeId: String, actor: Actor) = service.get(scopeId, actor)

    @PutMapping("/{scopeId}/owner-change-rule")
    fun putOwnerChangeRule(@PathVariable scopeId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: PdmOwnerChangeRulePut) =
        service.putOwnerChangeRule(scopeId, input.rule, actor, expected.value)

    @GetMapping("/{scopeId}/members")
    fun members(@PathVariable scopeId: String, actor: Actor) = service.members(scopeId, actor)

    @PutMapping("/{scopeId}/members/{userId}")
    fun put(@PathVariable scopeId: String, @PathVariable userId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: PdmMemberPut) =
        service.putMember(scopeId, userId, input.role, actor, expected.value)

    @DeleteMapping("/{scopeId}/members/{userId}")
    fun delete(@PathVariable scopeId: String, @PathVariable userId: String, actor: Actor, expected: ExpectedVersion) =
        service.deleteMember(scopeId, userId, actor, expected.value)

    @GetMapping("/{scopeId}/audit")
    fun audit(@PathVariable scopeId: String, actor: Actor) = service.audit(scopeId, actor)
}

/** 데모 범위 한 건. 데모·시드 스위치가 모두 켜진 local/test에서만 호출된다. */
@Component
@Order(10)
class PdmScopeDemoContributor(
    private val scopes: PdmScopeRepository,
    private val service: PdmScopeService,
    private val users: UserService,
) : PdmDemoContributor {
    override fun seed() {
        if (scopes.findByCode(PdmDemoFixtures.SCOPE_MAIN) != null) return
        val owner = users.findActiveActor("pm") ?: return
        val scope = service.create(owner, PdmScopeCreate(PdmDemoFixtures.SCOPE_MAIN, "구동 모듈 설계"))
        var version = scope.scopeVersion
        ROLES.forEach { (login, role) ->
            val user = users.findActiveActor(login) ?: return@forEach
            version = service.putMember(scope.id, user.userId, role, owner, version).scopeVersion
        }
    }

    private companion object {
        val ROLES = listOf(
            "engineer" to PdmRole.EDITOR,
            "qa" to PdmRole.APPROVER,
            "director" to PdmRole.APPROVER,
            "viewer" to PdmRole.VIEWER,
        )
    }
}
