package studio.plm.app.observability

import io.micrometer.core.instrument.Counter
import io.micrometer.core.instrument.MeterRegistry
import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.slf4j.LoggerFactory
import org.slf4j.MDC
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.web.filter.OncePerRequestFilter
import studio.plm.app.web.TraceIdFilter
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.TraceContext

/**
 * 모든 HTTP 요청의 소요 시간을 측정하고 구조화 로그를 남긴다.
 * - /actuator/health* 정상 요청은 DEBUG로 내려 노이즈를 줄인다.
 * - slow-request-threshold-ms 이상인 요청은 WARN 로그, 링버퍼 기록, Micrometer plm.http.slow.requests 증가를 수행한다.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
class RequestLoggingFilter(
    private val properties: ObservabilityProperties,
    private val ringBuffer: RuntimeEventRingBuffer,
    meterRegistry: MeterRegistry,
) : OncePerRequestFilter() {
    private val log = LoggerFactory.getLogger(javaClass)
    private val slowRequestCounter: Counter = Counter.builder(SLOW_REQUEST_METRIC)
        .description("Count of HTTP requests exceeding the configured slow request threshold")
        .register(meterRegistry)

    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        // 보고 자체의 503은 전용 지표만 센다. 외부 요청 번호도 일반 로그와 MDC에 전달하지 않는다.
        val endpoint = request.requestURI.removePrefix(request.contextPath)
        if (endpoint == ClientErrorController.CLIENT_ERRORS_PATH || endpoint == ClientErrorController.CLIENT_ERRORS_ADMIN_PATH) {
            val receipt = TraceIdFilter.traceIdOf(request)
            MDC.put(TraceContext.REQUEST_ID_MDC_KEY, receipt)
            response.setHeader(TraceIdFilter.REQUEST_ID_HEADER, receipt)
            if (endpoint == ClientErrorController.CLIENT_ERRORS_PATH) {
                chain.doFilter(request, response)
                return
            }
        }
        val startNanos = System.nanoTime()
        var thrown: Throwable? = null
        try {
            chain.doFilter(request, response)
        } catch (ex: Throwable) {
            thrown = ex
            throw ex
        } finally {
            val durationMs = (System.nanoTime() - startNanos) / 1_000_000L
            val status = if (thrown != null && response.status < 400) 500 else response.status
            val method = SensitiveDataMasker.sanitizeLogValue(request.method)
            val path = SensitiveDataMasker.sanitizeLogValue(request.requestURI)
            val traceId = TraceIdFilter.traceIdOf(request)
            val requestId = TraceIdFilter.requestIdOf(request)
            val userId = TraceContext.currentUserId()
            val isHealthProbe = path == "/actuator/health" || path.startsWith("/actuator/health/")

            if (!isHealthProbe) {
                ringBuffer.recordRequest(status = status)
            }

            if (!isHealthProbe && status >= 500 && request.getAttribute(ERROR_RECORDED_ATTRIBUTE) == null) {
                ringBuffer.recordError(
                    traceId = traceId,
                    requestId = requestId,
                    method = method,
                    path = path,
                    status = status,
                    errorCode = ErrorCode.INTERNAL_ERROR.name,
                    exceptionType = thrown?.javaClass?.simpleName ?: "ServerError",
                    userId = userId,
                )
            }

            if (durationMs >= properties.slowRequestThresholdMs) {
                slowRequestCounter.increment()
                ringBuffer.recordSlowRequest(
                    traceId = traceId,
                    requestId = requestId,
                    method = method,
                    path = path,
                    status = status,
                    durationMs = durationMs,
                    userId = userId,
                )
                log.warn(
                    "slow_http_request method={} path={} status={} durationMs={} thresholdMs={} traceId={} requestId={} userId={}",
                    method,
                    path,
                    status,
                    durationMs,
                    properties.slowRequestThresholdMs,
                    traceId,
                    requestId,
                    userId ?: "-",
                )
            } else if (status >= 500) {
                log.warn(
                    "http_request method={} path={} status={} durationMs={} traceId={} requestId={} userId={}",
                    method,
                    path,
                    status,
                    durationMs,
                    traceId,
                    requestId,
                    userId ?: "-",
                )
            } else if (isHealthProbe) {
                log.debug(
                    "http_request method={} path={} status={} durationMs={} traceId={} requestId={}",
                    method,
                    path,
                    status,
                    durationMs,
                    traceId,
                    requestId,
                )
            } else {
                log.info(
                    "http_request method={} path={} status={} durationMs={} traceId={} requestId={} userId={}",
                    method,
                    path,
                    status,
                    durationMs,
                    traceId,
                    requestId,
                    userId ?: "-",
                )
            }
        }
    }

    companion object {
        const val SLOW_REQUEST_METRIC = "plm.http.slow.requests"
        const val ERROR_RECORDED_ATTRIBUTE = "studio.plm.observability.errorRecorded"
    }
}
