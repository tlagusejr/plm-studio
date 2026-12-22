package studio.plm.core.user

enum class SystemRole { ADMIN, USER }

/**
 * 서버가 확인한 현재 사용자. 클라이언트가 보낸 역할·작성자 값으로 만들지 않는다.
 *
 * 컨트롤러는 `actor: Actor` 파라미터로 받는다(plm-app 인자 해석기가 주입).
 */
data class Actor(
    val userId: String,
    val login: String,
    val displayName: String,
    val systemRole: SystemRole,
) {
    val isAdmin: Boolean get() = systemRole == SystemRole.ADMIN
}

/** 사용자 공개 정보. GET /demo/users와 /me의 항목이다. */
data class UserView(
    val id: String,
    val login: String,
    val displayName: String,
    val systemRole: SystemRole,
)
