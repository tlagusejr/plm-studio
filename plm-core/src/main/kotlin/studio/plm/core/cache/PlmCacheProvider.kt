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

    /**
     * 해당 캐시 슬롯의 현재 무효화 세대가 [expectedGeneration]과 일치할 때만 값을 원자적으로 적재한다.
     *
     * 적재에 성공하면 `true`, 그사이 무효화가 발생해 stale 값 쓰기를 건너뛰었으면 `false`를 반환한다.
     */
    fun putIfCurrent(cacheName: String, key: String, value: Any, expectedGeneration: Long): Boolean {
        if (evictionGeneration(cacheName) != expectedGeneration) return false
        put(cacheName, key, value)
        return true
    }

    fun evict(cacheName: String, key: String)

    fun evictAll(cacheName: String)

    fun clearAll()

    /**
     * 캐시 슬롯별 무효화 세대 번호.
     *
     * `evict`/`evictAll`/`clearAll`이 캐시를 비우기 전에 세대를 먼저 증가시키므로,
     * 워밍업 등 적재 작업이 조회 전후 세대를 비교해 동시 무효화 경합 시 stale 항목을 즉시 폐기할 수 있다.
     */
    fun evictionGeneration(cacheName: String): Long = 0L

    fun stats(): List<CacheSlotStats>

    fun statsFor(cacheName: String): CacheSlotStats?
}
