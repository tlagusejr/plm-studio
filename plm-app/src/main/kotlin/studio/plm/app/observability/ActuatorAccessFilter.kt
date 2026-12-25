package studio.plm.app.observability

import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.beans.factory.ObjectProvider
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.stereotype.Component
import org.springframework.web.filter.OncePerRequestFilter
import studio.plm.app.config.DemoModeProperties
import studio.plm.app.web.ActorInterceptor
import studio.plm.app.web.ApiError
import studio.plm.app.web.TraceIdFilter
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.TraceContext
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import java.net.InetAddress
import java.nio.charset.StandardCharsets
import java.security.MessageDigest

/**
 * `/actuator/prometheus` 및 `/actuator/metrics` 하위 경로 접근 제어 필터.
 *
 * `/actuator/health`(및 liveness/readiness)는 공개 유지하며, 메트릭 엔드포인트는 다음 중 하나를 만족해야 허용한다:
 *  (a) PLM_METRICS_TOKEN 설정 시 Authorization: Bearer <token> 또는 X-Metrics-Token 상수 시간 비교 일치
 *  (b) allowLoopbackMetrics=true 이면서 request.remoteAddr이 루프백(127.0.0.1 / ::1, X-Forwarded-For 미신뢰)
 *  (c) 인증된 ADMIN 사용자
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 20)
class ActuatorAccessFilter(
    private val properties: ObservabilityProperties,
    private val demo: DemoModeProperties,
    private val usersProvider: ObjectProvider<UserService>,
    private val objectMapper: ObjectMapper,
) : OncePerRequestFilter() {

    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        if (!isProtectedMetricsPath(request)) {
            chain.doFilter(request, response)
            return
        }

        if (hasValidMetricsToken(request)) {
            chain.doFilter(request, response)
            return
        }

        if (properties.allowLoopbackMetrics && isLoopbackAddress(request.remoteAddr)) {
            chain.doFilter(request, response)
            return
        }

        val actor = resolveActor(request)
        if (actor != null) {
            TraceContext.setUserId(actor.userId)
            if (actor.isAdmin) {
                chain.doFilter(request, response)
                return
            }
            writeError(request, response, ErrorCode.FORBIDDEN, "메트릭 엔드포인트에 접근할 권한이 없습니다.")
            return
        }

        writeError(request, response, ErrorCode.UNAUTHENTICATED, "메트릭 엔드포인트 접근에 인증이 필요합니다.")
    }

    private fun isProtectedMetricsPath(request: HttpServletRequest): Boolean {
        val paths = listOfNotNull(request.requestURI, request.servletPath)
            .map { raw -> raw.substringBefore(';').replace(MULTI_SLASH, "/") }
        return paths.any { path ->
            path == "/actuator/prometheus" ||
                path.startsWith("/actuator/prometheus/") ||
                path == "/actuator/metrics" ||
                path.startsWith("/actuator/metrics/")
        }
    }

    private fun hasValidMetricsToken(request: HttpServletRequest): Boolean {
        val expected = properties.metricsToken
        if (expected.isBlank()) return false
        val expectedDigest = sha256(expected)
        val candidates = buildList {
            request.getHeader(HttpHeaders.AUTHORIZATION)
                ?.takeIf { it.startsWith("Bearer ", ignoreCase = true) }
                ?.substring(7)
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?.let(::add)
            request.getHeader(METRICS_TOKEN_HEADER)
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?.let(::add)
        }
        return candidates.any { candidate -> MessageDigest.isEqual(expectedDigest, sha256(candidate)) }
    }

    private fun resolveActor(request: HttpServletRequest): Actor? {
        val existing = request.getAttribute(ActorInterceptor.ACTOR_ATTRIBUTE) as? Actor
        if (existing != null) return existing
        if (!demo.enabled) return null
        val login = request.getHeaders(ActorInterceptor.DEMO_USER_HEADER).toList()
            .singleOrNull()
            ?.takeIf { it.isNotBlank() }
            ?: return null
        return usersProvider.ifAvailable?.findActiveActor(login)
    }

    private fun writeError(request: HttpServletRequest, response: HttpServletResponse, code: ErrorCode, message: String) {
        response.status = code.httpStatus
        response.characterEncoding = StandardCharsets.UTF_8.name()
        response.contentType = MediaType.APPLICATION_JSON_VALUE
        val body = ApiError(
            code = code,
            message = message,
            traceId = TraceIdFilter.traceIdOf(request),
            violations = emptyList(),
        )
        objectMapper.writeValue(response.writer, body)
    }

    companion object {
        const val METRICS_TOKEN_HEADER = "X-Metrics-Token"
        private val MULTI_SLASH = Regex("/+")

        private fun sha256(value: String): ByteArray =
            MessageDigest.getInstance("SHA-256").digest(value.toByteArray(StandardCharsets.UTF_8))

        /** X-Forwarded-For 등을 보지 않고 소켓 원격 주소(remoteAddr) 리터럴 IP만 판별한다. */
        internal fun isLoopbackAddress(remoteAddr: String?): Boolean {
            if (remoteAddr.isNullOrBlank()) return false
            val normalized = remoteAddr.trim().removePrefix("[").removeSuffix("]").substringBefore('%')
            return when (normalized) {
                "127.0.0.1", "::1", "0:0:0:0:0:0:0:1" -> true
                else -> {
                    val isIpLiteral = normalized.all { it.isDigit() || it == '.' || it == ':' || it in 'a'..'f' || it in 'A'..'F' }
                    if (!isIpLiteral) {
                        false
                    } else {
                        try {
                            InetAddress.getByName(normalized).isLoopbackAddress
                        } catch (_: Exception) {
                            false
                        }
                    }
                }
            }
        }
    }
}
