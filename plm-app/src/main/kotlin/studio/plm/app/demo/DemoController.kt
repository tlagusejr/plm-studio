package studio.plm.app.demo

import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.config.DemoModeProperties
import studio.plm.core.auth.AuthService
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.core.user.UserView

/** [items]는 전환과 멤버 선택에 쓰는 활성 사용자다. [inactiveItems]는 비활성 사용자의 이름을 표시할 때만 쓴다. */
data class DemoUsersResponse(val items: List<UserView>, val inactiveItems: List<UserView>)

@RestController
@RequestMapping("/api/v1")
class DemoController(
    private val demo: DemoModeProperties,
    private val users: UserService,
    private val authService: AuthService,
    private val cookies: AuthCookieSupport,
) {

    /**
     * 데모 모드에서만 공개한다. 꺼져 있으면 존재를 드러내지 않고 404다.
     * 이전 실로그인 모드의 만료·폐기·없는 세션 쿠키가 남아 있으면 삭제 쿠키를 내려 로컬 데모 전환 시 401에 갇히지 않게 한다.
     */
    @GetMapping("/demo/users")
    fun demoUsers(request: HttpServletRequest, response: HttpServletResponse): DemoUsersResponse {
        if (!demo.enabled) throw PlmException.notFound("요청한 경로를 찾을 수 없습니다.")
        val sessionTokens = cookies.extractSessionTokens(request)
        if (sessionTokens.size > 1 || (sessionTokens.size == 1 && authService.authenticateSession(sessionTokens.single()) == null)) {
            cookies.clearAuthCookies(response)
        }
        val (active, inactive) = users.listByActive()
        return DemoUsersResponse(active, inactive)
    }

    @GetMapping("/me")
    fun me(actor: Actor): UserView = UserView(actor.userId, actor.login, actor.displayName, actor.systemRole)
}
