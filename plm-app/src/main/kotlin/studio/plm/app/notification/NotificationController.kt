package studio.plm.app.notification

import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.notification.NotificationService
import studio.plm.core.notification.NotificationView
import studio.plm.core.user.Actor

data class NotificationList(val items: List<NotificationView>)
data class UnreadCount(val count: Long)

/** 로그인한 본인의 알림. 계약은 docs/common/notifications.yaml이다. */
@RestController
@RequestMapping("/api/v1/notifications")
class NotificationController(private val service: NotificationService) {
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
}
