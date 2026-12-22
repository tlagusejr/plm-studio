package studio.plm.app.demo

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.app.config.DemoModeProperties
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.core.user.UserView
import studio.plm.pms.api.ItemsResponse

@RestController
@RequestMapping("/api/v1")
class DemoController(private val demo: DemoModeProperties, private val users: UserService) {

    /** 데모 모드에서만 공개한다. 꺼져 있으면 존재를 드러내지 않고 404다. */
    @GetMapping("/demo/users")
    fun demoUsers(): ItemsResponse<UserView> {
        if (!demo.enabled) throw PlmException.notFound("요청한 경로를 찾을 수 없습니다.")
        return ItemsResponse(users.listActive())
    }

    @GetMapping("/me")
    fun me(actor: Actor): UserView = UserView(actor.userId, actor.login, actor.displayName, actor.systemRole)
}
