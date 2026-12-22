package studio.plm.core

import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.ComponentScan
import org.springframework.context.annotation.Configuration
import org.springframework.data.auditing.DateTimeProvider
import org.springframework.data.jpa.repository.config.EnableJpaAuditing
import studio.plm.core.time.BusinessCalendar
import studio.plm.core.time.nowUtc
import java.time.Clock
import java.time.ZoneId
import java.util.Optional

/**
 * plm-core 조립 단위. 앱은 컴포넌트 스캔으로, 슬라이스 테스트는 `@Import(CoreModuleConfiguration::class)`로 쓴다.
 *
 * 엔티티·저장소 스캔 범위는 조립하는 쪽이 정한다.
 */
@Configuration
@ComponentScan("studio.plm.core")
@EnableJpaAuditing(dateTimeProviderRef = "utcDateTimeProvider")
class CoreModuleConfiguration {

    /** 기록 시각은 항상 UTC다. 테스트는 @Primary 고정 Clock으로 바꾼다. */
    @Bean
    fun systemClock(): Clock = Clock.systemUTC()

    @Bean
    fun utcDateTimeProvider(clock: Clock): DateTimeProvider = DateTimeProvider { Optional.of(clock.nowUtc()) }

    /** 지연 판정 기준일에만 쓰는 업무 시간대. */
    @Bean
    fun businessCalendar(clock: Clock, @Value("\${plm.time.business-zone:Asia/Seoul}") zoneId: ZoneId) = BusinessCalendar(clock, zoneId)
}
