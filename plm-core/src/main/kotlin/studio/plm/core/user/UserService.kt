package studio.plm.core.user

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.cache.AfterCommitCacheEvictor
import studio.plm.core.cache.PlmCacheNames
import studio.plm.core.cache.PlmCacheProvider
import studio.plm.core.common.Normalizers
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode

@Service
class UserService(
    private val users: CoreUserRepository,
    private val cache: PlmCacheProvider,
    private val cacheEvictor: AfterCommitCacheEvictor,
) {

    /** login은 소문자로 정규화해 저장한다. 동시 생성 경합은 UNIQUE(login)가 막고 409 DUPLICATE로 매핑된다. */
    @Transactional
    fun create(login: String, displayName: String, systemRole: SystemRole = SystemRole.USER): UserView {
        requireValid(login, displayName)
        val normalized = Normalizers.login(login)
        if (users.existsByLogin(normalized)) throw PlmException.duplicate("이미 사용 중인 login입니다: $normalized")
        val saved = users.saveAndFlush(CoreUser(normalized, displayName.trim(), systemRole)).toView()
        cacheEvictor.evictUser(normalized)
        return saved
    }

    /** 활성 사용자만 반환한다. 미존재와 비활성은 구분하지 않는다. */
    fun findActiveActor(login: String): Actor? {
        val normalized = Normalizers.login(login)
        val load = {
            users.findByLogin(normalized)
                ?.takeIf { it.active && it.login == normalized }
                ?.toActor()
        }
        if (isInsideWriteTransaction()) return load()
        return cache.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, normalized, load)
    }

    fun findByLogin(login: String): UserView? {
        val normalized = Normalizers.login(login)
        val load = {
            users.findByLogin(normalized)
                ?.takeIf { it.login == normalized }
                ?.toView()
        }
        if (isInsideWriteTransaction()) return load()
        return cache.getOrLoad(PlmCacheNames.USER_VIEW_BY_LOGIN, normalized, load)
    }

    @Transactional(readOnly = true)
    fun findViews(userIds: Collection<String>): Map<String, UserView> =
        if (userIds.isEmpty()) emptyMap() else users.findAllById(userIds.toSet()).associate { it.id to it.toView() }

    /** 결재자 자격 검사용: 주어진 ID 중 활성 사용자만 추린다. (정합성을 위해 절대 캐시하지 않는다.) */
    @Transactional(readOnly = true)
    fun findActiveIds(userIds: Collection<String>): Set<String> =
        if (userIds.isEmpty()) emptySet() else users.findAllById(userIds.toSet()).filter { it.active }.mapTo(mutableSetOf()) { it.id }

    fun listActive(): List<UserView> {
        val load = { java.util.List.copyOf(users.findAllByActiveTrueOrderByLogin().map { it.toView() }) }
        if (isInsideWriteTransaction()) return load()
        return cache.getOrLoad(PlmCacheNames.USER_LIST_ACTIVE, PlmCacheNames.SINGLETON_KEY, load) ?: emptyList()
    }

    /** 쓰기 트랜잭션 내부에서는 미커밋·롤백 데이터가 캐시에 적재되지 않도록 캐시를 우회한다. */
    private fun isInsideWriteTransaction(): Boolean =
        TransactionSynchronizationManager.isActualTransactionActive() &&
            !TransactionSynchronizationManager.isCurrentTransactionReadOnly()

    /** 활성 사용자와 비활성 사용자. 한 번에 읽어 그 사이 상태가 바뀐 사람이 빠지거나 양쪽에 나오지 않게 한다. (절대 캐시하지 않는다.) */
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
