package studio.plm.app.admin

import com.fasterxml.jackson.databind.JsonNode
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditView
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.core.user.AdminUser
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserAdminService
import studio.plm.core.user.UserWork
import studio.plm.core.user.UserWorkService
import studio.plm.pms.api.ItemsResponse

data class AdminUserCreate(
    val login: String,
    val displayName: String,
    val systemRole: SystemRole,
    val initialPassword: String? = null,
) {
    override fun toString(): String =
        "AdminUserCreate(login=$login, displayName=$displayName, systemRole=$systemRole, initialPassword=***)"
}

data class AdminUserRolePut(val systemRole: SystemRole)

/** 값이 없거나 참·거짓이 아닐 때 false로 읽혀 비활성화되지 않도록 원문을 받아 직접 확인한다. */
data class AdminUserActivePut(val active: JsonNode?) {
    fun value(): Boolean = when {
        active == null || active.isNull -> throw PlmException.invalidInput(ViolationCode.REQUIRED, "active", "필수 값입니다.")
        !active.isBoolean -> throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "active", "값의 형식이 올바르지 않습니다.")
        else -> active.booleanValue()
    }
}

/** ADMIN 전용 사용자 관리. 권한은 서비스가 확인한다. 트랜잭션은 서비스가 열어야 하므로 여기에 @Transactional을 붙이지 않는다. */
@RestController
@RequestMapping("/api/v1/admin")
class AdminUserController(private val users: UserAdminService, private val work: UserWorkService) {

    @GetMapping("/users")
    fun list(actor: Actor): ItemsResponse<AdminUser> = ItemsResponse(users.list(actor))

    @PostMapping("/users")
    @ResponseStatus(HttpStatus.CREATED)
    fun create(actor: Actor, @RequestBody input: AdminUserCreate): AdminUser =
        users.create(actor, input.login, input.displayName, input.systemRole, input.initialPassword)

    @PutMapping("/users/{userId}/role")
    fun putRole(@PathVariable userId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: AdminUserRolePut): AdminUser =
        users.changeRole(actor, userId, expected.value, input.systemRole)

    @PutMapping("/users/{userId}/active")
    fun putActive(@PathVariable userId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: AdminUserActivePut): AdminUser =
        users.changeActive(actor, userId, expected.value, input.value())

    @GetMapping("/users/{userId}/work")
    fun work(@PathVariable userId: String, actor: Actor): UserWork = work.find(actor, userId)

    @GetMapping("/audit")
    fun audit(actor: Actor): ItemsResponse<AuditView> = ItemsResponse(users.audit(actor))
}
