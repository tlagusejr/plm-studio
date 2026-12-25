package studio.plm.core.cache

import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration

/**
 * 캐시를 비활성화하는 No-Op 공급자 (`plm.cache.provider=none`).
 *
 * 모든 조회는 항상 원본 loader를 직접 호출하고, 적재·무효화는 아무 작업도 수행하지 않는다.
 */
class NoOpCacheProvider(
    private val properties: CacheProperties,
) : PlmCacheProvider {

    override val providerName: String = "none"
    override val enabled: Boolean = false

    override fun cacheNames(): List<String> = PlmCacheNames.ALL

    override fun <T : Any> getOrLoad(cacheName: String, key: String, loader: () -> T?): T? = loader()

    override fun put(cacheName: String, key: String, value: Any) = Unit

    override fun putIfCurrent(cacheName: String, key: String, value: Any, expectedGeneration: Long): Boolean = false

    override fun evict(cacheName: String, key: String) = Unit

    override fun evictAll(cacheName: String) = Unit

    override fun clearAll() = Unit

    override fun stats(): List<CacheSlotStats> = PlmCacheNames.ALL.mapNotNull(::statsFor)

    override fun statsFor(cacheName: String): CacheSlotStats? {
        if (!PlmCacheNames.isKnown(cacheName)) return null
        val spec = properties.specFor(cacheName)
        return CacheSlotStats(
            name = cacheName,
            estimatedSize = 0L,
            hitCount = 0L,
            missCount = 0L,
            hitRate = 0.0,
            evictionCount = 0L,
            ttlSeconds = spec.ttl.toSeconds(),
            maxSize = spec.maxSize,
        )
    }
}

@Configuration
class NoOpCacheProviderConfiguration {
    @Bean
    @ConditionalOnProperty(name = ["plm.cache.provider"], havingValue = "none", matchIfMissing = true)
    @ConditionalOnMissingBean(PlmCacheProvider::class)
    fun noOpCacheProvider(properties: CacheProperties): PlmCacheProvider = NoOpCacheProvider(properties)
}
