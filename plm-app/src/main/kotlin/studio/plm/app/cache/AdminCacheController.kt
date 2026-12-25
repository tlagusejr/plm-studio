package studio.plm.app.cache

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.cache.CacheAdminService
import studio.plm.core.cache.CacheEvictResult
import studio.plm.core.cache.CacheStatsResponse
import studio.plm.core.cache.CacheWarmupResult
import studio.plm.core.user.Actor

data class CacheTargetRequest(
    val cacheName: String? = null,
)

/** ADMIN 전용 캐시 통계 조회·수동 초기화·수동 워밍업 API. */
@RestController
@RequestMapping("/api/v1/admin/cache")
class AdminCacheController(
    private val cacheAdminService: CacheAdminService,
) {

    @GetMapping("/stats")
    fun stats(actor: Actor): CacheStatsResponse = cacheAdminService.stats(actor)

    @PostMapping("/evict")
    fun evict(
        actor: Actor,
        @RequestBody(required = false) request: CacheTargetRequest?,
    ): CacheEvictResult = cacheAdminService.evict(actor, request?.cacheName)

    @PostMapping("/warmup")
    fun warmup(
        actor: Actor,
        @RequestBody(required = false) request: CacheTargetRequest?,
    ): CacheWarmupResult = cacheAdminService.warmup(actor, request?.cacheName)
}
