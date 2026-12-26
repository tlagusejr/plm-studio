package studio.plm.pdm.shared

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Component
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmOwnedTarget
import studio.plm.pdm.api.PdmOwnerPut
import studio.plm.pdm.api.PdmOwnerView
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.requireOwnerChange

/** 범위·품목·BOM·문서·ECO·ECR의 소유자 변경. 누가 누구에게 넘겼는지 감사에 남긴다. */
@Service
class PdmOwnerService(
    private val access: PdmAccess,
    private val members: PdmScopeMemberRepository,
    private val users: UserService,
    private val audit: AuditLogService,
    private val targets: ObjectProvider<PdmOwnedTarget>,
    private val notifications: NotificationOutbox,
) {
    @Transactional
    fun put(
        scopeId: String,
        entityType: String,
        entityId: String,
        actor: Actor,
        expected: Long,
        ownerId: String,
    ): PdmWriteResponse<PdmOwnerView> {
        val target = targets.orderedStream().filter { it.entityType == entityType }.findFirst().orElse(null)
        lateinit var before: String
        access.lockForWrite(scopeId, actor, expected) { locked ->
            before = target?.let { EntityIds.findCanonical(entityId) { id -> it.findOwner(scopeId, id) } }
                ?: throw PlmException.notFound("소유자를 바꿀 대상을 찾을 수 없습니다.")
            locked.requireOwnerChange(before, actor)
        }
        requireEligible(scopeId, entityType, ownerId)
        if (ownerId == before) throw PlmException.invalidInput(ViolationCode.DUPLICATE_VALUE, "ownerId", "이미 이 대상의 소유자입니다.")
        checkNotNull(target).changeOwner(scopeId, entityId, ownerId)
        val names = users.findViews(listOf(before, ownerId)).mapValues { it.value.displayName }
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            PdmRefs.ref(entityType, entityId),
            "PDM_OWNER_CHANGED",
            beforeState = "owner=${names[before]}($before)",
            afterState = "owner=${names[ownerId]}($ownerId)",
        )
        notifications.assigned(actor, before, ownerId, PdmRefs.ref(entityType, entityId), PdmRefs.scope(scopeId), expected)
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), PdmOwnerView(entityType, entityId, ownerId))
    }

    /** 초안을 고칠 수 있는 활성 멤버여야 한다. 범위 소유자는 항상 MANAGER이므로 새 소유자도 MANAGER여야 한다. */
    private fun requireEligible(scopeId: String, entityType: String, ownerId: String) {
        val role = EntityIds.findCanonical(ownerId) { members.findByScopeIdAndUserId(scopeId, it) }
            ?.takeIf { it.userId == ownerId && ownerId in users.findActiveIds(listOf(ownerId)) }
            ?.role
        if (role == null) throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, "ownerId", "이 범위의 활성 멤버가 아닙니다.")
        if (entityType == PdmRefs.SCOPE && role != PdmRole.MANAGER) {
            throw PlmException.invalidInput(ViolationCode.OWNER_ROLE_FIXED, "ownerId", "범위 소유자는 MANAGER여야 합니다.")
        }
        if (!role.canEdit) {
            throw PlmException.invalidInput(ViolationCode.OWNER_ROLE_FIXED, "ownerId", "소유자는 MANAGER나 EDITOR여야 합니다.")
        }
    }
}

/** 범위 자체. 루트 행은 이미 잠겨 있다. */
@Component
class PdmScopeOwnedTarget(private val scopes: PdmScopeRepository) : PdmOwnedTarget {
    override val entityType = PdmRefs.SCOPE

    override fun findOwner(scopeId: String, entityId: String): String? =
        if (entityId == scopeId) scopes.findById(scopeId).orElse(null)?.ownerId else null

    override fun changeOwner(scopeId: String, entityId: String, ownerId: String) {
        scopes.findById(scopeId).orElseThrow { PlmException.notFound("PDM 범위를 찾을 수 없습니다.") }.ownerId = ownerId
    }
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/owners")
class PdmOwnerController(private val service: PdmOwnerService) {
    @PutMapping("/{entityType}/{entityId}")
    fun put(
        @PathVariable scopeId: String,
        @PathVariable entityType: String,
        @PathVariable entityId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: PdmOwnerPut,
    ) = service.put(scopeId, entityType, entityId, actor, expected.value, input.ownerId)
}
