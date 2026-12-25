package studio.plm.core.cache

import org.slf4j.LoggerFactory
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.context.event.EventListener
import org.springframework.stereotype.Component
import java.time.Clock
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

enum class WarmupStatus {
    NEVER,
    SUCCEEDED,
    FAILED,
    SKIPPED,
}

data class CacheWarmupState(
    val status: WarmupStatus,
    val lastWarmedAt: Instant?,
    val loadedCount: Int,
    val durationMs: Long,
    val lastError: String?,
)

data class WarmupExecutionSummary(
    val warmedCaches: List<String>,
    val failedCaches: List<String>,
    val skippedCaches: List<String>,
    val totalLoadedCount: Int,
)

/**
 * 서버 기동(`ApplicationReadyEvent`) 및 관리자 수동 요청 시 캐시 워밍업을 수행한다.
 *
 * 개별 `CacheWarmupContributor` 실행 중 예외가 발생해도 WARN 로그만 남기고
 * 서버 기동을 실패시키지 않으며(lazy loading 폴백), 나머지 기여자 실행을 계속한다.
 */
@Component
class CacheWarmupRunner(
    private val properties: CacheProperties,
    private val cacheProvider: PlmCacheProvider,
    private val contributors: List<CacheWarmupContributor>,
    private val clock: Clock,
) {
    private val log = LoggerFactory.getLogger(javaClass)
    private val states = ConcurrentHashMap<String, CacheWarmupState>()

    @EventListener(ApplicationReadyEvent::class)
    fun onApplicationReady() {
        if (!properties.warmupEnabled || !cacheProvider.enabled) {
            log.debug(
                "기동 캐시 워밍업을 건너뜁니다. provider={}, warmupEnabled={}",
                cacheProvider.providerName,
                properties.warmupEnabled,
            )
            return
        }
        val summary = warmupAll()
        log.info(
            "기동 캐시 워밍업을 마쳤습니다. provider={}, warmed={}, failed={}, skipped={}, loaded={}",
            cacheProvider.providerName,
            summary.warmedCaches.size,
            summary.failedCaches.size,
            summary.skippedCaches.size,
            summary.totalLoadedCount,
        )
    }

    fun warmupAll(): WarmupExecutionSummary {
        val now = Instant.now(clock)
        if (!cacheProvider.enabled) {
            PlmCacheNames.ALL.forEach { name ->
                states[name] = CacheWarmupState(WarmupStatus.SKIPPED, now, 0, 0L, null)
            }
            return WarmupExecutionSummary(
                warmedCaches = emptyList(),
                failedCaches = emptyList(),
                skippedCaches = PlmCacheNames.ALL,
                totalLoadedCount = 0,
            )
        }

        val warmed = linkedSetOf<String>()
        val failed = linkedSetOf<String>()
        var totalLoaded = 0

        for (contributor in contributors) {
            val targets = contributor.cacheNames.filter(PlmCacheNames::isKnown)
            if (targets.isEmpty()) continue
            val outcome = executeContributor(contributor, null, targets)
            totalLoaded += outcome.loadedCount
            if (outcome.succeeded) {
                warmed += targets
            } else {
                failed += targets
            }
        }

        val skipped = PlmCacheNames.ALL.filter { it !in warmed && it !in failed }
        return WarmupExecutionSummary(
            warmedCaches = warmed.toList(),
            failedCaches = failed.toList(),
            skippedCaches = skipped,
            totalLoadedCount = totalLoaded,
        )
    }

    fun warmup(cacheName: String): WarmupExecutionSummary {
        val now = Instant.now(clock)
        if (!cacheProvider.enabled) {
            states[cacheName] = CacheWarmupState(WarmupStatus.SKIPPED, now, 0, 0L, null)
            return WarmupExecutionSummary(
                warmedCaches = emptyList(),
                failedCaches = emptyList(),
                skippedCaches = listOf(cacheName),
                totalLoadedCount = 0,
            )
        }

        val matching = contributors.filter { cacheName in it.cacheNames }
        if (matching.isEmpty()) {
            states[cacheName] = CacheWarmupState(WarmupStatus.SKIPPED, now, 0, 0L, null)
            return WarmupExecutionSummary(
                warmedCaches = emptyList(),
                failedCaches = emptyList(),
                skippedCaches = listOf(cacheName),
                totalLoadedCount = 0,
            )
        }

        var succeeded = true
        var totalLoaded = 0
        for (contributor in matching) {
            val outcome = executeContributor(contributor, cacheName, listOf(cacheName))
            totalLoaded += outcome.loadedCount
            if (!outcome.succeeded) succeeded = false
        }

        return WarmupExecutionSummary(
            warmedCaches = if (succeeded) listOf(cacheName) else emptyList(),
            failedCaches = if (!succeeded) listOf(cacheName) else emptyList(),
            skippedCaches = emptyList(),
            totalLoadedCount = totalLoaded,
        )
    }

    fun stateFor(cacheName: String): CacheWarmupState =
        states[cacheName] ?: CacheWarmupState(
            status = WarmupStatus.NEVER,
            lastWarmedAt = null,
            loadedCount = 0,
            durationMs = 0L,
            lastError = null,
        )

    private data class ContributorOutcome(val succeeded: Boolean, val loadedCount: Int)

    private fun executeContributor(
        contributor: CacheWarmupContributor,
        targetCacheName: String?,
        affectedCaches: List<String>,
    ): ContributorOutcome {
        val started = System.nanoTime()
        return try {
            val loaded = contributor.warmup(targetCacheName)
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            val finishedAt = Instant.now(clock)
            affectedCaches.forEach { name ->
                states[name] = CacheWarmupState(
                    status = WarmupStatus.SUCCEEDED,
                    lastWarmedAt = finishedAt,
                    loadedCount = loaded,
                    durationMs = elapsedMs,
                    lastError = null,
                )
            }
            ContributorOutcome(succeeded = true, loadedCount = loaded)
        } catch (ex: Exception) {
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            val finishedAt = Instant.now(clock)
            val errorType = ex.javaClass.simpleName
            log.warn(
                "캐시 워밍업 실패 — lazy loading으로 폴백합니다. contributor={}, caches={}, errorType={}",
                contributor.javaClass.simpleName,
                affectedCaches,
                errorType,
                ex,
            )
            affectedCaches.forEach { name ->
                states[name] = CacheWarmupState(
                    status = WarmupStatus.FAILED,
                    lastWarmedAt = finishedAt,
                    loadedCount = 0,
                    durationMs = elapsedMs,
                    lastError = errorType,
                )
            }
            ContributorOutcome(succeeded = false, loadedCount = 0)
        }
    }
}
