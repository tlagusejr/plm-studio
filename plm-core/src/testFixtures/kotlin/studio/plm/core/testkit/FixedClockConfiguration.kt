package studio.plm.core.testkit

import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

/** 테스트가 시각을 바꿀 수 있는 UTC Clock. */
class MutableClock(@Volatile private var current: Instant) : Clock() {
    fun set(instant: Instant) {
        current = instant
    }

    override fun instant(): Instant = current
    override fun getZone(): ZoneId = ZoneOffset.UTC
    override fun withZone(zone: ZoneId): Clock = if (zone == ZoneOffset.UTC) this else fixed(current, zone)
}

@TestConfiguration(proxyBeanMethods = false)
class FixedClockConfiguration {
    @Bean
    @Primary
    fun mutableTestClock() = MutableClock(DEFAULT_INSTANT)

    companion object {
        val DEFAULT_INSTANT: Instant = Instant.parse("2026-12-22T03:00:00Z")
    }
}
