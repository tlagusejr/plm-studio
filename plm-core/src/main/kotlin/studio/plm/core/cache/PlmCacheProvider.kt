package studio.plm.core.cache

/** 개별 캐시 슬롯의 런타임 통계 스냅샷. */
data class CacheSlotStats(
    val name: String,
    val estimatedSize: Long,
    val hitCount: Long,
    val missCount: Long,
    val hitRate: Double,
    val evictionCount: Long,
    val ttlSeconds: Long,
    val maxSize: Long,
)

/**
 * 캐시 공급자 SPI.
 *
 * 기본 구현은 Caffeine 로컬 캐시(`CaffeineCacheProvider`)와 비활성(`NoOpCacheProvider`)이며,
 * 추후 Redis 분산 캐시 구현 빈을 등록하면 업무 코드 변경 없이 `plm.cache.provider=redis`로 전환할 수 있다.
 */
interface PlmCacheProvider {
    val providerName: String
    val enabled: Boolean

    fun cacheNames(): List<String>

    /** 캐시에서 조회하고 없으면 [loader]를 실행해 비-null 값만 저장한 뒤 반환한다. */
    fun <T : Any> getOrLoad(cacheName: String, key: String, loader: () -> T?): T?

    /** 워밍업 등 사전 적재 용도. */
    fun put(cacheName: String, key: String, value: Any)

    fun evict(cacheName: String, key: String)

    fun evictAll(cacheName: String)

    fun clearAll()

    fun stats(): List<CacheSlotStats>

    fun statsFor(cacheName: String): CacheSlotStats?
}
