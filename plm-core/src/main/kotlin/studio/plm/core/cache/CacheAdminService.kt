package studio.plm.core.cache

import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import java.time.Clock
import java.time.Instant

data class CacheEntryStatsView(
    val name: String,
    val description: String,
    val estimatedSize: Long,
    val hitCount: Long,
    val missCount: Long,
    val hitRate: Double,
    val evictionCount: Long,
    val ttlSeconds: Long,
    val maxSize: Long,
    val warmupStatus: WarmupStatus,
    val lastWarmedAt: Instant?,
    val lastWarmupLoadedCount: Int,
    val lastWarmupDurationMs: Long,
    val lastWarmupError: String?,
)

data class CacheStatsResponse(
    val provider: String,
    val enabled: Boolean,
    val warmupEnabled: Boolean,
    val generatedAt: Instant,
    val caches: List<CacheEntryStatsView>,
)

data class CacheEvictResult(
    val provider: String,
    val target: String,
    val evictedCaches: List<String>,
    val occurredAt: Instant,
)

data class CacheWarmupResult(
    val provider: String,
    val target: String,
    val warmedCaches: List<String>,
    val failedCaches: List<String>,
    val skippedCaches: List<String>,
    val totalLoadedCount: Int,
    val occurredAt: Instant,
)

/**
 * ADMIN 전용 캐시 통계 조회·수동 초기화·수동 워밍업 서비스.
 *
 * 수동 초기화와 워밍업은 모두 `CORE/CACHE` 범위의 감사 기록을 남긴다.
 */
@Service
class CacheAdminService(
    private val properties: CacheProperties,
    private val cacheProvider: PlmCacheProvider,
    private val evictor: AfterCommitCacheEvictor,
    private val warmupRunner: CacheWarmupRunner,
    private val audit: AuditLogService,
    private val clock: Clock,
    transactionManager: PlatformTransactionManager,
) {
    private val tx = TransactionTemplate(transactionManager)

    fun stats(actor: Actor): CacheStatsResponse {
        requireAdmin(actor)
        val entries = cacheProvider.stats().map { slot ->
            val warmup = warmupRunner.stateFor(slot.name)
            CacheEntryStatsView(
                name = slot.name,
                description = PlmCacheNames.descriptionOf(slot.name),
                estimatedSize = slot.estimatedSize,
                hitCount = slot.hitCount,
                missCount = slot.missCount,
                hitRate = slot.hitRate,
                evictionCount = slot.evictionCount,
                ttlSeconds = slot.ttlSeconds,
                maxSize = slot.maxSize,
                warmupStatus = warmup.status,
                lastWarmedAt = warmup.lastWarmedAt,
                lastWarmupLoadedCount = warmup.loadedCount,
                lastWarmupDurationMs = warmup.durationMs,
                lastWarmupError = warmup.lastError,
            )
        }
        return CacheStatsResponse(
            provider = cacheProvider.providerName,
            enabled = cacheProvider.enabled,
            warmupEnabled = properties.warmupEnabled,
            generatedAt = Instant.now(clock),
            caches = entries,
        )
    }

    fun evict(actor: Actor, cacheName: String?): CacheEvictResult {
        requireAdmin(actor)
        val validated = validateOptionalCacheName(cacheName)
        val target = validated ?: TARGET_ALL
        val evictedCaches = if (validated == null) PlmCacheNames.ALL else listOf(validated)

        val occurredAt = checkNotNull(
            tx.execute {
                val now = Instant.now(clock)
                audit.record(
                    actorId = actor.userId,
                    scope = SCOPE,
                    subject = ExternalArtifactRef(ModuleCodes.CORE, ENTITY_TYPE, target),
                    action = if (validated == null) ACTION_EVICT_ALL else ACTION_EVICT,
                    beforeState = "provider=${cacheProvider.providerName}",
                    afterState = "caches=${evictedCaches.joinToString(",")}",
                )
                if (validated == null) {
                    evictor.clearAll()
                } else {
                    evictor.evictAll(validated)
                }
                now
            },
        )

        return CacheEvictResult(
            provider = cacheProvider.providerName,
            target = target,
            evictedCaches = evictedCaches,
            occurredAt = occurredAt,
        )
    }

    fun warmup(actor: Actor, cacheName: String?): CacheWarmupResult {
        requireAdmin(actor)
        val validated = validateOptionalCacheName(cacheName)
        val target = validated ?: TARGET_ALL

        // 워밍업 기여자 실패가 감사 기록 트랜잭션을 rollback-only로 오염시키지 않도록 트랜잭션 밖에서 실행한다.
        val summary = if (validated == null) warmupRunner.warmupAll() else warmupRunner.warmup(validated)
        val occurredAt = checkNotNull(
            tx.execute {
                val now = Instant.now(clock)
                audit.record(
                    actorId = actor.userId,
                    scope = SCOPE,
                    subject = ExternalArtifactRef(ModuleCodes.CORE, ENTITY_TYPE, target),
                    action = if (validated == null) ACTION_WARMUP_ALL else ACTION_WARMUP,
                    beforeState = "provider=${cacheProvider.providerName}",
                    afterState = "warmed=${summary.warmedCaches.size}, failed=${summary.failedCaches.size}, " +
                        "skipped=${summary.skippedCaches.size}, loaded=${summary.totalLoadedCount}",
                )
                now
            },
        )

        return CacheWarmupResult(
            provider = cacheProvider.providerName,
            target = target,
            warmedCaches = summary.warmedCaches,
            failedCaches = summary.failedCaches,
            skippedCaches = summary.skippedCaches,
            totalLoadedCount = summary.totalLoadedCount,
            occurredAt = occurredAt,
        )
    }

    private fun requireAdmin(actor: Actor) {
        if (!actor.isAdmin) {
            throw PlmException.forbidden("관리자만 접근할 수 있습니다.")
        }
    }

    private fun validateOptionalCacheName(cacheName: String?): String? {
        if (cacheName == null) return null
        if (cacheName.isBlank() || !PlmCacheNames.isKnown(cacheName)) {
            throw PlmException.invalidInput(
                ViolationCode.INVALID_FORMAT,
                "cacheName",
                "알 수 없는 캐시 이름입니다: $cacheName",
            )
        }
        return cacheName
    }

    companion object {
        val SCOPE = ScopeRef(ModuleCodes.CORE, "CACHE")
        const val ENTITY_TYPE = "CACHE"
        const val TARGET_ALL = "ALL"
        const val ACTION_EVICT = "CACHE_EVICT"
        const val ACTION_EVICT_ALL = "CACHE_EVICT_ALL"
        const val ACTION_WARMUP = "CACHE_WARMUP"
        const val ACTION_WARMUP_ALL = "CACHE_WARMUP_ALL"
    }
}
