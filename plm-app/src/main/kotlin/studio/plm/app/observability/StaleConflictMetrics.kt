package studio.plm.app.observability

import io.micrometer.core.instrument.Counter
import io.micrometer.core.instrument.MeterRegistry
import jakarta.servlet.http.HttpServletRequest
import org.springframework.stereotype.Component
import org.springframework.web.servlet.HandlerMapping

/**
 * 실제로 409 STALE_VERSION으로 답한 횟수를 작업별로 센다. 응답·재시도·초안 복구에는 관여하지 않는다.
 *
 * 태그는 정해진 HTTP 메서드와 코드에 선언된 경로 템플릿(`/api/v1/pdm/scopes/{scopeId}/parts`)뿐이라 종류가 유한하다.
 * 실제 주소·쿼리·ID·사용자·본문은 읽지 않는다. 템플릿을 모르면 주소로 대신하지 않고 UNKNOWN으로 센다.
 */
@Component
class StaleConflictMetrics(private val registry: MeterRegistry) {
    fun record(request: HttpServletRequest) {
        Counter.builder(METRIC)
            .description("Count of responses rejected with 409 STALE_VERSION by operation")
            .tag("method", request.method?.takeIf { it in METHODS } ?: UNKNOWN)
            .tag("operation", request.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE) as? String ?: UNKNOWN)
            .register(registry)
            .increment()
    }

    companion object {
        const val METRIC = "plm.conflict.stale"
        const val UNKNOWN = "UNKNOWN"
        private val METHODS = setOf("GET", "POST", "PUT", "PATCH", "DELETE")
    }
}
