package studio.plm.it.core

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Import
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.test.context.TestPropertySource
import studio.plm.core.testkit.FixedClockConfiguration
import studio.plm.core.testkit.MutableClock
import studio.plm.core.time.BusinessCalendar
import studio.plm.core.user.UserService
import java.time.Clock
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset

@CoreIntegrationTest
@Import(FixedClockConfiguration::class)
class BusinessDateTest(
    @Autowired private val clock: MutableClock,
    @Autowired private val calendar: BusinessCalendar,
    @Autowired private val users: UserService,
    @Autowired private val jdbc: JdbcClient,
) {
    private val endDate = LocalDate.of(2026, 12, 22)

    @Test
    fun `서울 자정 전후로 지연 판정이 바뀐다`() {
        clock.set(Instant.parse("2026-12-22T14:59:59.999999Z"))
        assertThat(calendar.today()).isEqualTo("2026-12-22")
        assertThat(BusinessCalendar.isOverdue(endDate, completed = false, today = calendar.today())).isFalse()

        clock.set(Instant.parse("2026-12-22T15:00:00Z"))
        assertThat(calendar.today()).isEqualTo("2026-12-23")
        assertThat(BusinessCalendar.isOverdue(endDate, completed = false, today = calendar.today())).isTrue()
        assertThat(BusinessCalendar.isOverdue(endDate, completed = true, today = calendar.today())).isFalse()
    }

    @Test
    fun `DB 기록 시각은 업무 시간대와 무관하게 UTC다`() {
        clock.set(Instant.parse("2026-12-22T15:30:00.123456Z"))
        val id = users.create("utc-user", "UTC").id
        val stored = jdbc.sql("select created_at from core_user where id = ?").param(id).query(LocalDateTime::class.java).single()
        assertThat(stored).isEqualTo(LocalDateTime.of(2026, 12, 22, 15, 30, 0, 123_456_000))
    }
}

/** 같은 순간이라도 설정한 ZoneId에 따라 기준일이 달라진다. */
@CoreIntegrationTest
@TestPropertySource(properties = ["plm.time.business-zone=America/New_York"])
class BusinessZoneSettingTest(@Autowired private val calendar: BusinessCalendar) {
    @Test
    fun `ZoneId 설정을 바꾸면 기준일이 바뀐다`() {
        assertThat(calendar.zoneId).isEqualTo(ZoneId.of("America/New_York"))
        val instant = Clock.fixed(Instant.parse("2026-12-22T15:00:00Z"), ZoneOffset.UTC)
        val end = LocalDate.of(2026, 12, 22)
        assertThat(BusinessCalendar.isOverdue(end, false, BusinessCalendar(instant, calendar.zoneId).today())).isFalse()
        assertThat(BusinessCalendar.isOverdue(end, false, BusinessCalendar(instant, ZoneId.of("Asia/Seoul")).today())).isTrue()
    }
}
