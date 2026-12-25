package studio.plm.core.testkit

import org.springframework.boot.test.context.TestComponent
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.user.CoreUserRepository

/**
 * 테스트 준비용 비활성화. 권한, 버전, 감사 없이 바꾸므로 운영 코드는 `UserAdminService`를 쓴다.
 *
 * 잠그지 않고 읽어 커밋할 때 UPDATE한다. 잠금 충돌 테스트가 이 순서에 기댄다. core 구성의 스캔이 등록하므로 `@Import`가 필요 없다.
 */
@TestComponent
class UserDeactivator(private val users: CoreUserRepository) {
    @Transactional
    fun deactivate(userId: String) {
        users.findById(userId).orElseThrow().deactivate()
    }
}
