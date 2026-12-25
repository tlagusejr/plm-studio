package studio.plm.core.cache

import org.springframework.stereotype.Component
import studio.plm.core.user.CoreUserRepository

/**
 * 활성 사용자 정보를 한 번의 조회로 1단계 사용자 캐시 3종에 적재한다.
 *
 * DB 조회 직전에 각 대상 슬롯의 무효화 세대를 기록하고, 적재 시 `putIfCurrent`로
 * 무효화 세대가 그대로일 때만 원자적으로 기록한다. 그사이 사용자 비활성화·역할 변경·생성으로
 * 세대가 바뀌었으면 stale 적재를 즉시 중단하고 해당 슬롯을 비워 일관성을 보장한다.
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
        var storedUsers = 0

        if (PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN in targetSlots) {
            val slot = PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN
            val before = generationsBefore.getValue(slot)
            var slotStored = 0
            for (user in activeUsers) {
                if (!cacheProvider.putIfCurrent(slot, user.login, user.toActor(), before)) {
                    cacheProvider.evictAll(slot)
                    slotStored = 0
                    break
                }
                slotStored++
            }
            if (slotStored > 0 && cacheProvider.evictionGeneration(slot) != before) {
                cacheProvider.evictAll(slot)
                slotStored = 0
            }
            storedUsers = maxOf(storedUsers, slotStored)
        }

        if (PlmCacheNames.USER_VIEW_BY_LOGIN in targetSlots) {
            val slot = PlmCacheNames.USER_VIEW_BY_LOGIN
            val before = generationsBefore.getValue(slot)
            var slotStored = 0
            for (user in activeUsers) {
                if (!cacheProvider.putIfCurrent(slot, user.login, user.toView(), before)) {
                    cacheProvider.evictAll(slot)
                    slotStored = 0
                    break
                }
                slotStored++
            }
            if (slotStored > 0 && cacheProvider.evictionGeneration(slot) != before) {
                cacheProvider.evictAll(slot)
                slotStored = 0
            }
            storedUsers = maxOf(storedUsers, slotStored)
        }

        if (PlmCacheNames.USER_LIST_ACTIVE in targetSlots) {
            val slot = PlmCacheNames.USER_LIST_ACTIVE
            val before = generationsBefore.getValue(slot)
            val stored = cacheProvider.putIfCurrent(
                slot,
                PlmCacheNames.SINGLETON_KEY,
                java.util.List.copyOf(activeUsers.map { it.toView() }),
                before,
            )
            if (!stored || cacheProvider.evictionGeneration(slot) != before) {
                cacheProvider.evict(slot, PlmCacheNames.SINGLETON_KEY)
            } else {
                storedUsers = maxOf(storedUsers, activeUsers.size)
            }
        }

        return storedUsers
    }
}
