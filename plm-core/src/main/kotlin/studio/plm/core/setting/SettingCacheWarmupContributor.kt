package studio.plm.core.setting

import org.springframework.stereotype.Component
import studio.plm.core.cache.CacheWarmupContributor
import studio.plm.core.cache.PlmCacheNames
import studio.plm.core.cache.PlmCacheProvider

@Component
class SettingCacheWarmupContributor(
    private val settings: CoreSystemSettingRepository,
    private val cache: PlmCacheProvider,
) : CacheWarmupContributor {
    override val cacheNames = setOf(PlmCacheNames.SYSTEM_SETTINGS_PUBLIC, PlmCacheNames.SYSTEM_SETTINGS_ALL)

    override fun warmup(targetCacheName: String?): Int {
        if (insideWriteTransaction()) return 0
        val generations = cacheNames.filter { targetCacheName == null || it == targetCacheName }
            .associateWith(cache::evictionGeneration)
        val rows = settings.snapshot()
        return generations.map { (slot, generation) ->
            val values = rows.forSlot(slot)
            if (cache.putIfCurrent(slot, PlmCacheNames.SINGLETON_KEY, values, generation)) values.size else 0
        }.maxOrNull() ?: 0
    }
}
