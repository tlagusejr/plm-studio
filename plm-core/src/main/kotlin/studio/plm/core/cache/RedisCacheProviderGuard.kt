package studio.plm.core.cache

import org.springframework.beans.factory.config.ConfigurableListableBeanFactory
import org.springframework.beans.factory.support.BeanDefinitionBuilder
import org.springframework.beans.factory.support.BeanDefinitionRegistry
import org.springframework.beans.factory.support.BeanDefinitionRegistryPostProcessor
import org.springframework.cache.CacheManager
import org.springframework.context.EnvironmentAware
import org.springframework.core.env.Environment
import org.springframework.stereotype.Component
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.LongAdder

/**
 * `plm.cache.provider=redis` 설정 시 실제 Redis 캐시 구현 빈이 없는 상태로 기동되는 것을 차단한다.
 *
 * - 커스텀 Redis `PlmCacheProvider` 빈이 등록돼 있으면 그대로 사용한다.
 * - `RedisCacheManager` 등 Redis 계열 Spring `CacheManager` 빈이 등록돼 있으면 어댑터로 감싸 연결한다.
 * - 둘 다 없으면 로컬 캐시로 조용히 폴백하지 않고 명확한 설정 안내 예외로 기동을 중단한다.
 */
@Component
class RedisCacheProviderGuard : BeanDefinitionRegistryPostProcessor, EnvironmentAware {

    private lateinit var environment: Environment

    override fun setEnvironment(environment: Environment) {
        this.environment = environment
    }

    override fun postProcessBeanDefinitionRegistry(registry: BeanDefinitionRegistry) {
        val provider = environment.getProperty("plm.cache.provider")?.trim() ?: return
        if (!provider.equals("redis", ignoreCase = true)) return

        val beanFactory = registry as? ConfigurableListableBeanFactory ?: return
        val existingProviders = beanFactory.getBeanNamesForType(PlmCacheProvider::class.java, true, false)
        if (existingProviders.isNotEmpty()) return

        val redisCacheManagerName = beanFactory.getBeanNamesForType(CacheManager::class.java, true, false)
            .firstOrNull { name ->
                val type = beanFactory.getType(name, false)
                type != null && type.name.contains("Redis", ignoreCase = true)
            }

        if (redisCacheManagerName != null) {
            val definition = BeanDefinitionBuilder
                .genericBeanDefinition(SpringCacheManagerPlmCacheProvider::class.java)
                .addConstructorArgValue("redis")
                .addConstructorArgReference(redisCacheManagerName)
                .addConstructorArgReference(
                    beanFactory.getBeanNamesForType(CacheProperties::class.java, true, false).first(),
                )
                .beanDefinition
            registry.registerBeanDefinition("redisCacheManagerPlmCacheProvider", definition)
            return
        }

        throw IllegalStateException(
            "plm.cache.provider=redis로 설정되었으나 Redis PlmCacheProvider 또는 RedisCacheManager 빈이 등록되어 있지 않습니다. " +
                "로컬 캐시(caffeine/none)로 조용히 폴백하지 않으므로 Redis 구현 빈을 등록하거나 " +
                "plm.cache.provider를 caffeine 또는 none으로 변경하세요.",
        )
    }

    override fun postProcessBeanFactory(beanFactory: ConfigurableListableBeanFactory) = Unit
}

/**
 * Spring `CacheManager`(예: `RedisCacheManager`)를 `PlmCacheProvider` SPI로 연결하는 어댑터.
 */
class SpringCacheManagerPlmCacheProvider(
    override val providerName: String,
    private val cacheManager: CacheManager,
    private val properties: CacheProperties,
) : PlmCacheProvider {

    override val enabled: Boolean = true

    private val hits = ConcurrentHashMap<String, LongAdder>()
    private val misses = ConcurrentHashMap<String, LongAdder>()
    private val evictions = ConcurrentHashMap<String, LongAdder>()
    private val generations: Map<String, AtomicLong> = PlmCacheNames.ALL.associateWith { AtomicLong(0L) }

    override fun cacheNames(): List<String> = PlmCacheNames.ALL

    @Suppress("UNCHECKED_CAST")
    override fun <T : Any> getOrLoad(cacheName: String, key: String, loader: () -> T?): T? {
        val cache = cacheManager.getCache(cacheName)
            ?: throw IllegalStateException("CacheManager에 캐시 '$cacheName'가 정의되어 있지 않습니다.")
        val existing = cache.get(key)
        if (existing != null) {
            hits.computeIfAbsent(cacheName) { LongAdder() }.increment()
            return existing.get() as T?
        }
        misses.computeIfAbsent(cacheName) { LongAdder() }.increment()
        val genBefore = evictionGeneration(cacheName)
        val loaded = loader()
        if (loaded != null) {
            putIfCurrent(cacheName, key, loaded, genBefore)
        }
        return loaded
    }

    override fun put(cacheName: String, key: String, value: Any) {
        val cache = cacheManager.getCache(cacheName)
            ?: throw IllegalStateException("CacheManager에 캐시 '$cacheName'가 정의되어 있지 않습니다.")
        cache.put(key, value)
    }

    override fun evict(cacheName: String, key: String) {
        generations[cacheName]?.incrementAndGet()
        cacheManager.getCache(cacheName)?.evict(key)
        evictions.computeIfAbsent(cacheName) { LongAdder() }.increment()
    }

    override fun evictAll(cacheName: String) {
        generations[cacheName]?.incrementAndGet()
        cacheManager.getCache(cacheName)?.clear()
        evictions.computeIfAbsent(cacheName) { LongAdder() }.increment()
    }

    override fun clearAll() {
        generations.values.forEach { it.incrementAndGet() }
        PlmCacheNames.ALL.forEach { name ->
            cacheManager.getCache(name)?.clear()
            evictions.computeIfAbsent(name) { LongAdder() }.increment()
        }
    }

    override fun evictionGeneration(cacheName: String): Long =
        generations[cacheName]?.get() ?: 0L

    override fun stats(): List<CacheSlotStats> = PlmCacheNames.ALL.mapNotNull(::statsFor)

    override fun statsFor(cacheName: String): CacheSlotStats? {
        if (!PlmCacheNames.isKnown(cacheName)) return null
        val spec = properties.specFor(cacheName)
        val hitCount = hits[cacheName]?.sum() ?: 0L
        val missCount = misses[cacheName]?.sum() ?: 0L
        val total = hitCount + missCount
        val hitRate = if (total == 0L) 0.0 else hitCount.toDouble() / total.toDouble()
        return CacheSlotStats(
            name = cacheName,
            estimatedSize = 0L,
            hitCount = hitCount,
            missCount = missCount,
            hitRate = hitRate,
            evictionCount = evictions[cacheName]?.sum() ?: 0L,
            ttlSeconds = spec.ttl.toSeconds(),
            maxSize = spec.maxSize,
        )
    }
}
