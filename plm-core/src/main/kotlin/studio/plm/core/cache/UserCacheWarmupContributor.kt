package studio.plm.core.cache

import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.user.CoreUserRepository

/**
 * 활성 사용자 정보를 한 번의 조회로 1단계 사용자 캐시 3종에 적재한다.
 */
@Component
class UserCacheWarmupContributor(
    private val users: CoreUserRepository,
    private val cacheProvider: PlmCacheProvider,
) : CacheWarmupContributor {

    override val cacheNames: Set<String> = setOf(
        PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN,
        PlmCacheNames.USER_VIEW_BY_LOGIN,
        PlmCacheNames.USER_LIST_ACTIVE,
    )

    @Transactional(readOnly = true)
    override fun warmup(targetCacheName: String?): Int {
        val activeUsers = users.findAllByActiveTrueOrderByLogin()
        if (targetCacheName == null || targetCacheName == PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN) {
            activeUsers.forEach { user ->
                cacheProvider.put(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, user.login, user.toActor())
            }
        }
        if (targetCacheName == null || targetCacheName == PlmCacheNames.USER_VIEW_BY_LOGIN) {
            activeUsers.forEach { user ->
                cacheProvider.put(PlmCacheNames.USER_VIEW_BY_LOGIN, user.login, user.toView())
            }
        }
        if (targetCacheName == null || targetCacheName == PlmCacheNames.USER_LIST_ACTIVE) {
            cacheProvider.put(
                PlmCacheNames.USER_LIST_ACTIVE,
                PlmCacheNames.SINGLETON_KEY,
                java.util.List.copyOf(activeUsers.map { it.toView() }),
            )
        }
        return activeUsers.size
    }
}
