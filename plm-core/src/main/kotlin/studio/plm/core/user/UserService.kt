package studio.plm.core.user

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.Normalizers
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode

@Service
class UserService(private val users: CoreUserRepository) {

    /** login은 소문자로 정규화해 저장한다. 동시 생성 경합은 UNIQUE(login)가 막고 409 DUPLICATE로 매핑된다. */
    @Transactional
    fun create(login: String, displayName: String, systemRole: SystemRole = SystemRole.USER): UserView {
        requireValid(login, displayName)
        val normalized = Normalizers.login(login)
        if (users.existsByLogin(normalized)) throw PlmException.duplicate("이미 사용 중인 login입니다: $normalized")
        return users.saveAndFlush(CoreUser(normalized, displayName.trim(), systemRole)).toView()
    }

    @Transactional
    fun deactivate(userId: String) {
        users.findById(userId).orElseThrow { PlmException.notFound("사용자를 찾을 수 없습니다.") }.deactivate()
    }

    /** 활성 사용자만 반환한다. 미존재와 비활성은 구분하지 않는다. */
    @Transactional(readOnly = true)
    fun findActiveActor(login: String): Actor? =
        users.findByLogin(Normalizers.login(login))?.takeIf { it.active }?.toActor()

    @Transactional(readOnly = true)
    fun findByLogin(login: String): UserView? = users.findByLogin(Normalizers.login(login))?.toView()

    @Transactional(readOnly = true)
    fun findViews(userIds: Collection<String>): Map<String, UserView> =
        if (userIds.isEmpty()) emptyMap() else users.findAllById(userIds.toSet()).associate { it.id to it.toView() }

    /** 결재자 자격 검사용: 주어진 ID 중 활성 사용자만 추린다. */
    @Transactional(readOnly = true)
    fun findActiveIds(userIds: Collection<String>): Set<String> =
        if (userIds.isEmpty()) emptySet() else users.findAllById(userIds.toSet()).filter { it.active }.mapTo(mutableSetOf()) { it.id }

    @Transactional(readOnly = true)
    fun listActive(): List<UserView> = users.findAllByActiveTrueOrderByLogin().map { it.toView() }

    /** 활성 사용자와 비활성 사용자. 한 번에 읽어 그 사이 상태가 바뀐 사람이 빠지거나 양쪽에 나오지 않게 한다. */
    @Transactional(readOnly = true)
    fun listByActive(): Pair<List<UserView>, List<UserView>> {
        val (active, inactive) = users.findAllByOrderByLogin().partition { it.active }
        return active.map { it.toView() } to inactive.map { it.toView() }
    }

    companion object {
        private val LOGIN_PATTERN = Regex("^[a-z0-9][a-z0-9._-]{0,63}$")

        /** 형식만 확인한다. DB를 읽지 않으므로 잠그기 전에 부를 수 있다. */
        internal fun requireValid(login: String, displayName: String) {
            if (!LOGIN_PATTERN.matches(Normalizers.login(login))) {
                throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "login", "login은 영문 소문자·숫자·._- 1~64자입니다.")
            }
            if (displayName.isBlank() || displayName.length > 100) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "displayName", "표시 이름은 1~100자입니다.")
            }
        }
    }
}
