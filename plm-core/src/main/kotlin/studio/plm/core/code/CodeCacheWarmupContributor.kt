package studio.plm.core.code

import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.cache.CacheWarmupContributor
import studio.plm.core.cache.PlmCacheNames.COMMON_CODE_BY_GROUP
import studio.plm.core.cache.PlmCacheProvider

@Component
@Order(0)
class CodeCacheWarmupContributor(
    private val groups: CoreCodeGroupRepository,
    private val items: CoreCodeItemRepository,
    private val cache: PlmCacheProvider,
) : CacheWarmupContributor {
    override val cacheNames = setOf(COMMON_CODE_BY_GROUP)

    override fun warmup(targetCacheName: String?): Int {
        if (targetCacheName != null && targetCacheName !in cacheNames) return 0
        if (TransactionSynchronizationManager.isActualTransactionActive()) return 0
        val generation = cache.evictionGeneration(COMMON_CODE_BY_GROUP)
        val activeGroups = groups.findAllByActiveTrue()
        val byGroup = items.findAllByActiveTrueOrderBySortOrderAscCodeAsc().groupBy({ it.groupCode }, { it.view() })
        var stored = 0
        for (group in activeGroups) {
            val snapshot = java.util.List.copyOf(byGroup[group.code].orEmpty())
            // 쓰기가 먼저 끝났으면 남은 적재를 중단한다. 이미 적재한 키는 쓰기의 커밋 후 무효화가 처리한다.
            if (!cache.putIfCurrent(COMMON_CODE_BY_GROUP, group.code, snapshot, generation)) break
            stored++
        }
        return stored
    }
}
