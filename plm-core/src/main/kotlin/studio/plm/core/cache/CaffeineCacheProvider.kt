package studio.plm.core.cache

import com.github.benmanes.caffeine.cache.Cache
import com.github.benmanes.caffeine.cache.Caffeine
import io.micrometer.core.instrument.MeterRegistry
import io.micrometer.core.instrument.binder.cache.CaffeineCacheMetrics
import org.springframework.beans.factory.ObjectProvider
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.util.concurrent.atomic.AtomicLong

/**
 * Caffeine 로컬 캐시 공급자.
 *
 * 모든 공식 슬롯에 `recordStats()`를 활성화하고, `MeterRegistry` 빈이 존재하면
 * `CaffeineCacheMetrics.monitor(registry, nativeCache, name)`를 자동 바인딩해
 * `/actuator/prometheus`(`cache_gets_total{cache=...}`)와 즉시 연동한다.
 */
class CaffeineCacheProvider(
    private val properties: CacheProperties,
    meterRegistry: MeterRegistry? = null,
) : PlmCacheProvider {

    override val providerName: String = "caffeine"
    override val enabled: Boolean = true

    private val generations: Map<String, AtomicLong> = PlmCacheNames.ALL.associateWith { AtomicLong(0L) }

    private val caches: Map<String, Cache<String, Any>> = PlmCacheNames.ALL.associateWith { name ->
        val spec = properties.specFor(name)
        val nativeCache: Cache<String, Any> = Caffeine.newBuilder()
            .expireAfterWrite(spec.ttl)
            .maximumSize(spec.maxSize)
            .recordStats()
            .build()
        if (meterRegistry != null) {
            CaffeineCacheMetrics.monitor(meterRegistry, nativeCache, name)
        }
        nativeCache
    }

    override fun cacheNames(): List<String> = PlmCacheNames.ALL

    @Suppress("UNCHECKED_CAST")
    override fun <T : Any> getOrLoad(cacheName: String, key: String, loader: () -> T?): T? {
        val cache = requireCache(cacheName)
        // getIfPresent는 recordStats()/Micrometer hit·miss를 기록하되 키 잠금을 잡지 않는다.
        // loader()(DB I/O)를 반드시 캐시 잠금 밖에서 실행해 HikariCP 커넥션 풀 ↔ 캐시 키 잠금 교착을 차단한다.
        val hit = cache.getIfPresent(key)
        if (hit != null) return hit as T

        val genBefore = evictionGeneration(cacheName)
        val loaded = loader()
        if (loaded != null) {
            putIfCurrent(cacheName, key, loaded, genBefore)
        }
        return loaded
    }

    override fun put(cacheName: String, key: String, value: Any) {
        requireCache(cacheName).put(key, value)
    }

    override fun putIfCurrent(cacheName: String, key: String, value: Any, expectedGeneration: Long): Boolean {
        val cache = requireCache(cacheName)
        val gen = generations.getValue(cacheName)
        var stored = false
        cache.asMap().compute(key) { _, existing ->
            if (gen.get() == expectedGeneration) {
                stored = true
                value
            } else {
                existing
            }
        }
        return stored
    }

    override fun evict(cacheName: String, key: String) {
        val cache = requireCache(cacheName)
        val gen = generations.getValue(cacheName)
        // 순수 인메모리 compute 안에서 세대 증가와 키 삭제를 원자적으로 수행해 putIfCurrent와 직렬화한다.
        cache.asMap().compute(key) { _, _ ->
            gen.incrementAndGet()
            null
        }
        cache.cleanUp()
    }

    override fun evictAll(cacheName: String) {
        val cache = requireCache(cacheName)
        generations.getValue(cacheName).incrementAndGet()
        cache.invalidateAll()
        cache.cleanUp()
    }

    override fun clearAll() {
        generations.values.forEach { it.incrementAndGet() }
        caches.values.forEach { cache ->
            cache.invalidateAll()
            cache.cleanUp()
        }
    }

    override fun evictionGeneration(cacheName: String): Long =
        generations[cacheName]?.get() ?: throw IllegalArgumentException("알 수 없는 캐시 이름입니다: $cacheName")

    override fun stats(): List<CacheSlotStats> = PlmCacheNames.ALL.mapNotNull(::statsFor)

    override fun statsFor(cacheName: String): CacheSlotStats? {
        val cache = caches[cacheName] ?: return null
        val spec = properties.specFor(cacheName)
        val s = cache.stats()
        val total = s.hitCount() + s.missCount()
        val hitRate = if (total == 0L) 0.0 else s.hitCount().toDouble() / total.toDouble()
        return CacheSlotStats(
            name = cacheName,
            estimatedSize = cache.estimatedSize(),
            hitCount = s.hitCount(),
            missCount = s.missCount(),
            hitRate = hitRate,
            evictionCount = s.evictionCount(),
            ttlSeconds = spec.ttl.toSeconds(),
            maxSize = spec.maxSize,
        )
    }

    private fun requireCache(cacheName: String): Cache<String, Any> =
        caches[cacheName] ?: throw IllegalArgumentException("알 수 없는 캐시 이름입니다: $cacheName")
}

@Configuration
class CaffeineCacheProviderConfiguration {
    @Bean
    @ConditionalOnProperty(name = ["plm.cache.provider"], havingValue = "caffeine")
    @ConditionalOnMissingBean(PlmCacheProvider::class)
    fun caffeineCacheProvider(
        properties: CacheProperties,
        meterRegistryProvider: ObjectProvider<MeterRegistry>,
    ): PlmCacheProvider = CaffeineCacheProvider(properties, meterRegistryProvider.ifAvailable)
}
