package studio.plm.core.time

import java.time.Clock
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.ChronoUnit

/** DB `DATETIME(6)` 정밀도에 맞춘 현재 UTC 시각. 저장 전후 값이 달라지지 않게 한다. */
fun Clock.nowUtc(): Instant = instant().truncatedTo(ChronoUnit.MICROS)

/**
 * 업무 기준일. 기록 시각은 UTC [Clock]을 쓰고 지연 판정의 '오늘'만 설정된 [ZoneId]로 구한다.
 *
 * 한 요청에서 [today]를 한 번만 구해 [isOverdue]에 넘긴다.
 */
class BusinessCalendar(private val clock: Clock, val zoneId: ZoneId) {
    fun today(): LocalDate = LocalDate.now(clock.withZone(zoneId))

    companion object {
        /** 종료일이 오늘보다 이르고 아직 끝나지 않은 작업만 지연이다. 종료일 당일은 지연이 아니다. */
        fun isOverdue(endDate: LocalDate, completed: Boolean, today: LocalDate): Boolean =
            !completed && endDate.isBefore(today)
    }
}
