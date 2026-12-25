package studio.plm.app.auth

import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.app.config.DemoModeProperties
import studio.plm.app.demo.DemoUsersResponse
import studio.plm.app.web.ActorInterceptor
import studio.plm.core.auth.AuthService
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService

data class AuthModeResponse(
    val demoEnabled: Boolean,
    val passwordLoginEnabled: Boolean,
)

data class LoginRequest(
    val login: String,
    val password: String,
) {
    override fun toString(): String = "LoginRequest(login=$login, password=***)"
}

data class ChangePasswordRequest(
    val currentPassword: String,
    val newPassword: String,
) {
    override fun toString(): String = "ChangePasswordRequest(currentPassword=***, newPassword=***)"
}

data class AdminPasswordResetRequest(
    val newPassword: String,
) {
    override fun toString(): String = "AdminPasswordResetRequest(newPassword=***)"
}

data class AuthMeResponse(
    val id: String,
    val login: String,
    val displayName: String,
    val systemRole: SystemRole,
    val mustChangePassword: Boolean,
    val authMode: String,
)

/**
 * 실제 로그인·로그아웃·내 인증 상태·비밀번호 변경·관리자 비밀번호 초기화 엔드포인트.
 *
 * 트랜잭션은 AuthService가 관리하므로 컨트롤러에는 @Transactional을 붙이지 않는다.
 */
@RestController
@RequestMapping("/api/v1")
class AuthController(
    private val demo: DemoModeProperties,
    private val authService: AuthService,
    private val cookies: AuthCookieSupport,
    private val users: UserService,
) {

    @GetMapping("/auth/mode")
    fun mode(): AuthModeResponse = AuthModeResponse(
        demoEnabled = demo.enabled,
        passwordLoginEnabled = true,
    )

    @PostMapping("/auth/login")
    fun login(@RequestBody input: LoginRequest, response: HttpServletResponse): AuthMeResponse {
        val result = authService.login(input.login, input.password)
        cookies.setAuthCookies(response, result.sessionToken, result.csrfToken)
        return AuthMeResponse(
            id = result.actor.userId,
            login = result.actor.login,
            displayName = result.actor.displayName,
            systemRole = result.actor.systemRole,
            mustChangePassword = result.mustChangePassword,
            authMode = ActorInterceptor.AUTH_MODE_SESSION,
        )
    }

    @PostMapping("/auth/logout")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    fun logout(request: HttpServletRequest, response: HttpServletResponse) {
        val tokens = cookies.extractSessionTokens(request)
        if (tokens.size > 1) {
            throw PlmException.unauthenticated()
        }
        val csrfHeader = request.getHeaders(AuthCookieSupport.CSRF_HEADER).toList().singleOrNull()
        authService.logout(tokens.singleOrNull(), csrfHeader)
        cookies.clearAuthCookies(response)
    }

    @GetMapping("/auth/me")
    fun me(actor: Actor, request: HttpServletRequest): AuthMeResponse {
        val authMode = request.getAttribute(ActorInterceptor.AUTH_MODE_ATTRIBUTE) as? String ?: ActorInterceptor.AUTH_MODE_DEMO
        val mustChange = request.getAttribute(ActorInterceptor.MUST_CHANGE_PASSWORD_ATTRIBUTE) as? Boolean
            ?: authService.mustChangePassword(actor.userId)
        return AuthMeResponse(
            id = actor.userId,
            login = actor.login,
            displayName = actor.displayName,
            systemRole = actor.systemRole,
            mustChangePassword = mustChange,
            authMode = authMode,
        )
    }

    /** 실로그인 모드에서 프로젝트·PDM 멤버 및 담당자 선택 후보를 조회한다. 인증된 사용자 전용이다. */
    @GetMapping("/auth/users")
    fun listUsers(): DemoUsersResponse {
        val (active, inactive) = users.listByActive()
        return DemoUsersResponse(active, inactive)
    }

    @PutMapping("/auth/password")
    fun changePassword(
        actor: Actor,
        @RequestBody input: ChangePasswordRequest,
        request: HttpServletRequest,
        response: HttpServletResponse,
    ): AuthMeResponse {
        val authMode = request.getAttribute(ActorInterceptor.AUTH_MODE_ATTRIBUTE) as? String ?: ActorInterceptor.AUTH_MODE_DEMO
        val isSession = authMode == ActorInterceptor.AUTH_MODE_SESSION
        val result = authService.changePassword(actor, input.currentPassword, input.newPassword, rotateSession = isSession)
        val newSessionToken = result.newSessionToken
        val newCsrfToken = result.newCsrfToken
        if (newSessionToken != null && newCsrfToken != null) {
            cookies.setAuthCookies(response, newSessionToken, newCsrfToken)
        }
        return AuthMeResponse(
            id = result.actor.userId,
            login = result.actor.login,
            displayName = result.actor.displayName,
            systemRole = result.actor.systemRole,
            mustChangePassword = false,
            authMode = authMode,
        )
    }

    @PostMapping("/admin/users/{userId}/password-reset")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    fun resetPassword(
        @PathVariable userId: String,
        actor: Actor,
        @RequestBody input: AdminPasswordResetRequest,
    ) {
        authService.resetPassword(actor, userId, input.newPassword)
    }
}
