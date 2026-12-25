package studio.plm.core.cache

import org.springframework.stereotype.Component
import studio.plm.core.user.CoreUserRepository

/**
 * 활성 사용자 정보를 한 번의 조회로 1단계 사용자 캐시 3종에 적재한다.
 *
 * DB 조회 직전에 각 대상 슬롯의 무효화 세대를 기록하고, `put` 완료 직후 세대가 바뀌었으면
 * (그사이 사용자 비활성화·역할 변경·생성으로 무효화가 발생했으면) 방금 적재한 슬롯을 즉시 비워
 * stale `Actor`/`UserView`/목록이 캐시에 남지 않게 방어한다.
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

    override fun warmup(targetCacheName: String?): Int {
        val targetSlots = if (targetCacheName == null) {
            listOf(
                PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN,
                PlmCacheNames.USER_VIEW_BY_LOGIN,
                PlmCacheNames.USER_LIST_ACTIVE,
            )
        } else {
            listOf(targetCacheName)
        }

        val generationsBefore = targetSlots.associateWith { cacheProvider.evictionGeneration(it) }
        val activeUsers = users.findAllByActiveTrueOrderByLogin()

        if (PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN in targetSlots) {
            val slot = PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN
            val before = generationsBefore.getValue(slot)
            if (cacheProvider.evictionGeneration(slot) == before) {
                activeUsers.forEach { user ->
                    cacheProvider.put(slot, user.login, user.toActor())
                }
            }
            if (cacheProvider.evictionGeneration(slot) != before) {
                cacheProvider.evictAll(slot)
            }
        }

        if (PlmCacheNames.USER_VIEW_BY_LOGIN in targetSlots) {
            val slot = PlmCacheNames.USER_VIEW_BY_LOGIN
            val before = generationsBefore.getValue(slot)
            if (cacheProvider.evictionGeneration(slot) == before) {
                activeUsers.forEach { user ->
                    cacheProvider.put(slot, user.login, user.toView())
                }
            }
            if (cacheProvider.evictionGeneration(slot) != before) {
                cacheProvider.evictAll(slot)
            }
        }

        if (PlmCacheNames.USER_LIST_ACTIVE in targetSlots) {
            val slot = PlmCacheNames.USER_LIST_ACTIVE
            val before = generationsBefore.getValue(slot)
            if (cacheProvider.evictionGeneration(slot) == before) {
                cacheProvider.put(
                    slot,
                    PlmCacheNames.SINGLETON_KEY,
                    java.util.List.copyOf(activeUsers.map { it.toView() }),
                )
            }
            if (cacheProvider.evictionGeneration(slot) != before) {
                cacheProvider.evict(slot, PlmCacheNames.SINGLETON_KEY)
            }
        }

        return activeUsers.size
    }
}
