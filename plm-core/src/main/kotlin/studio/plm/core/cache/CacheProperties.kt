package studio.plm.core.cache

import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.Configuration
import java.time.Duration

enum class CacheProviderType {
    CAFFEINE,
    REDIS,
    NONE,
}

data class CacheSlotSpec(
    val ttl: Duration = Duration.ofMinutes(5),
    val maxSize: Long = 1000L,
) {
    init {
        require(!ttl.isNegative && !ttl.isZero) { "캐시 ttl은 0보다 커야 합니다: $ttl" }
        require(maxSize > 0L) { "캐시 maxSize는 1 이상이어야 합니다: $maxSize" }
    }
}

/**
 * 캐시 계층 설정(`plm.cache.*`).
 *
 * 앱 실행(`application.yml`)은 `provider=caffeine`, `warmup-enabled=true`를 기본값으로 둔다.
 * `application-test.yml`과 슬라이스 테스트는 `provider=none`, `warmup-enabled=false`를 기본으로 두어
 * raw JDBC 기반 테스트가 stale cache의 영향을 받지 않게 보호한다.
 */
@ConfigurationProperties(prefix = "plm.cache")
data class CacheProperties(
    val provider: CacheProviderType = CacheProviderType.NONE,
    val warmupEnabled: Boolean = false,
    val defaultTtl: Duration = Duration.ofMinutes(5),
    val defaultMaxSize: Long = 1000L,
    val specs: Map<String, CacheSlotSpec> = emptyMap(),
) {
    init {
        require(!defaultTtl.isNegative && !defaultTtl.isZero) { "plm.cache.default-ttl은 0보다 커야 합니다: $defaultTtl" }
        require(defaultMaxSize > 0L) { "plm.cache.default-max-size는 1 이상이어야 합니다: $defaultMaxSize" }
    }

    fun specFor(cacheName: String): CacheSlotSpec =
        specs[cacheName] ?: DEFAULT_SPECS[cacheName] ?: CacheSlotSpec(defaultTtl, defaultMaxSize)

    companion object {
        val DEFAULT_SPECS: Map<String, CacheSlotSpec> = mapOf(
            PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN to CacheSlotSpec(Duration.ofMinutes(5), 2000L),
            PlmCacheNames.USER_VIEW_BY_LOGIN to CacheSlotSpec(Duration.ofMinutes(5), 2000L),
            PlmCacheNames.USER_LIST_ACTIVE to CacheSlotSpec(Duration.ofMinutes(5), 16L),
            PlmCacheNames.COMMON_CODE_BY_GROUP to CacheSlotSpec(Duration.ofMinutes(30), 1000L),
            PlmCacheNames.SYSTEM_SETTINGS_PUBLIC to CacheSlotSpec(Duration.ofMinutes(10), 64L),
            PlmCacheNames.SYSTEM_SETTINGS_ALL to CacheSlotSpec(Duration.ofMinutes(10), 64L),
        )
    }
}

@Configuration
@EnableConfigurationProperties(CacheProperties::class)
class PlmCachePropertiesConfiguration
