package studio.plm.core.cache

/**
 * 캐시 워밍업 기여자 SPI.
 *
 * 각 도메인 모듈이 이 인터페이스를 빈으로 구현하면 서버 기동(`ApplicationReadyEvent`)과
 * 관리자 수동 워밍업(`POST /api/v1/admin/cache/warmup`)이 자동으로 순회 실행한다.
 */
interface CacheWarmupContributor {
    /** 이 기여자가 적재하는 캐시 슬롯 이름 목록. */
    val cacheNames: Set<String>

    /**
     * 워밍업 실행.
     *
     * [targetCacheName]이 null이면 이 기여자의 모든 슬롯을, 지정되면 해당 슬롯만 적재하고
     * 적재한 항목 건수를 반환한다.
     */
    fun warmup(targetCacheName: String? = null): Int
}
