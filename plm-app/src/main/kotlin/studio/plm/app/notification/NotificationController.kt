package studio.plm.app.notification

import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.ModelAttribute
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestHeader
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.PlmException
import studio.plm.core.notification.NotificationService
import studio.plm.core.notification.NotificationView
import studio.plm.core.user.Actor

data class NotificationList(val items: List<NotificationView>)
data class UnreadCount(val count: Long)

/** 로그인한 본인의 알림. 계약은 docs/common/notifications.yaml이다. */
@RestController
@RequestMapping("/api/v1/notifications")
class NotificationController(private val service: NotificationService) {
    /**
     * 화면이 보여 주는 사용자와 인증된 사용자가 다르면 어느 경로든 읽거나 바꾸기 전에 401로 끝낸다.
     * 다른 탭에서 계정을 바꾸면 쿠키만 새 사용자의 것이 되고 이전 탭의 화면은 그대로 남기 때문이다. 서버의 세션은 건드리지 않는다.
     */
    @ModelAttribute
    fun requireSameUser(actor: Actor, @RequestHeader(EXPECTED_USER_HEADER, required = false) expected: String?) {
        if (expected != null && expected != actor.userId) throw PlmException.unauthenticated("화면의 사용자와 로그인한 사용자가 다릅니다.")
    }

    @GetMapping
    fun list(actor: Actor, @RequestParam(defaultValue = "${NotificationService.DEFAULT_LIMIT}") limit: Int) = NotificationList(service.list(actor, limit))

    @GetMapping("/unread-count")
    fun unreadCount(actor: Actor) = UnreadCount(service.unreadCount(actor))

    @PostMapping("/{id}/read")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    fun markRead(actor: Actor, @PathVariable id: String) = service.markRead(actor, id)

    @PostMapping("/read-all")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    fun markAllRead(actor: Actor) = service.markAllRead(actor)

    companion object {
        const val EXPECTED_USER_HEADER = "X-Expected-User-Id"
    }
}
