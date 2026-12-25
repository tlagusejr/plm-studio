package studio.plm.app.web

import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.slf4j.MDC
import org.springframework.core.MethodParameter
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.http.HttpHeaders
import org.springframework.stereotype.Component
import org.springframework.web.bind.support.WebDataBinderFactory
import org.springframework.web.context.request.NativeWebRequest
import org.springframework.web.context.request.RequestAttributes
import org.springframework.web.filter.OncePerRequestFilter
import org.springframework.web.method.support.HandlerMethodArgumentResolver
import org.springframework.web.method.support.ModelAndViewContainer
import org.springframework.web.servlet.HandlerInterceptor
import studio.plm.app.auth.AuthCookieSupport
import studio.plm.app.config.DemoModeProperties
import studio.plm.app.observability.SensitiveDataMasker
import studio.plm.core.auth.AuthService
import studio.plm.core.auth.PasswordHasher
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.TraceContext
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import java.util.Locale
import java.util.UUID

/**
 * 요청마다 서버가 UUID 36자 traceId를 발급해 X-Trace-Id 응답 헤더와 MDC에 넣는다.
 * X-Request-Id 요청 헤더가 안전한 패턴(^[A-Za-z0-9._-]{1,64}$)에 맞으면 채택하고, 아니면 traceId를 사용한다.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class TraceIdFilter : OncePerRequestFilter() {
    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        val traceId = UUID.randomUUID().toString()
        val requestId = resolveRequestId(request, traceId)
        request.setAttribute(ATTRIBUTE, traceId)
        request.setAttribute(REQUEST_ID_ATTRIBUTE, requestId)
        response.setHeader(HEADER, traceId)
        response.setHeader(REQUEST_ID_HEADER, requestId)

        MDC.put(TraceContext.MDC_KEY, traceId)
        MDC.put(TraceContext.REQUEST_ID_MDC_KEY, requestId)
        MDC.put(TraceContext.HTTP_METHOD_MDC_KEY, SensitiveDataMasker.sanitizeLogValue(request.method))
        MDC.put(TraceContext.REQUEST_PATH_MDC_KEY, SensitiveDataMasker.sanitizeLogValue(request.requestURI))
        try {
            chain.doFilter(request, response)
        } finally {
            TraceContext.clear()
        }
    }

    private fun resolveRequestId(request: HttpServletRequest, fallback: String): String {
        val candidate = request.getHeaders(REQUEST_ID_HEADER).toList().singleOrNull()
        return if (candidate != null && REQUEST_ID_PATTERN.matches(candidate)) candidate else fallback
    }

    companion object {
        const val HEADER = "X-Trace-Id"
        const val REQUEST_ID_HEADER = "X-Request-Id"
        private const val ATTRIBUTE = "studio.plm.traceId"
        private const val REQUEST_ID_ATTRIBUTE = "studio.plm.requestId"
        private val REQUEST_ID_PATTERN = Regex("^[A-Za-z0-9._-]{1,64}$")

        /** MDC가 비워진 오류 디스패치에서도 같은 traceId를 돌려준다. */
        fun traceIdOf(request: HttpServletRequest): String =
            TraceContext.currentTraceId() ?: request.getAttribute(ATTRIBUTE) as? String ?: UUID.randomUUID().toString()

        /** MDC가 비워진 오류 디스패치에서도 같은 requestId를 돌려준다. */
        fun requestIdOf(request: HttpServletRequest): String =
            TraceContext.currentRequestId() ?: request.getAttribute(REQUEST_ID_ATTRIBUTE) as? String ?: traceIdOf(request)
    }
}

/**
 * 보호 API의 사용자 확인.
 *
 * 1) PLM_SESSION 쿠키가 있으면 SHA-256 해시 조회·미만료·미폐기·활성 사용자를 검증하고,
 *    상태 변경 요청(POST/PUT/PATCH/DELETE)은 X-CSRF-Token을 상수 시간 비교로 검증한다.
 * 2) 쿠키가 없고 데모 모드가 켜져 있으면 기존 X-Demo-User로 활성 사용자를 해석한다(CSRF 미적용).
 * 3) 그 밖에는 401 UNAUTHENTICATED다.
 * 업무 트랜잭션 밖에서 끝나므로 쓰기의 첫 SQL에 영향을 주지 않는다.
 */
@Component
class ActorInterceptor(
    private val demo: DemoModeProperties,
    private val users: UserService,
    private val authService: AuthService,
    private val cookies: AuthCookieSupport,
) : HandlerInterceptor {
    override fun preHandle(request: HttpServletRequest, response: HttpServletResponse, handler: Any): Boolean {
        val sessionTokens = cookies.extractSessionTokens(request)
        if (sessionTokens.size > 1) throw PlmException.unauthenticated()
        if (sessionTokens.size == 1) {
            val session = authService.authenticateSession(sessionTokens.single()) ?: throw PlmException.unauthenticated()
            if (request.method.uppercase(Locale.ROOT) in MUTATING_METHODS) {
                val csrfHeader = request.getHeaders(AuthCookieSupport.CSRF_HEADER).toList().singleOrNull()
                if (csrfHeader.isNullOrBlank() || !PasswordHasher.constantTimeEquals(csrfHeader, session.csrfToken)) {
                    throw PlmException.forbidden("CSRF 토큰이 유효하지 않습니다.")
                }
            }
            request.setAttribute(ACTOR_ATTRIBUTE, session.actor)
            request.setAttribute(AUTH_MODE_ATTRIBUTE, AUTH_MODE_SESSION)
            request.setAttribute(MUST_CHANGE_PASSWORD_ATTRIBUTE, session.mustChangePassword)
            TraceContext.setUserId(session.actor.userId)
            return true
        }

        if (!demo.enabled) throw PlmException.unauthenticated()
        val headers = request.getHeaders(DEMO_USER_HEADER).toList()
        val login = headers.singleOrNull()?.takeIf { it.isNotBlank() } ?: throw PlmException.unauthenticated()
        val actor = users.findActiveActor(login) ?: throw PlmException.unauthenticated("활성 사용자가 아닙니다.")
        request.setAttribute(ACTOR_ATTRIBUTE, actor)
        request.setAttribute(AUTH_MODE_ATTRIBUTE, AUTH_MODE_DEMO)
        request.setAttribute(MUST_CHANGE_PASSWORD_ATTRIBUTE, false)
        TraceContext.setUserId(actor.userId)
        return true
    }

    companion object {
        const val DEMO_USER_HEADER = "X-Demo-User"
        const val ACTOR_ATTRIBUTE = "studio.plm.actor"
        const val AUTH_MODE_ATTRIBUTE = "studio.plm.authMode"
        const val MUST_CHANGE_PASSWORD_ATTRIBUTE = "studio.plm.mustChangePassword"
        const val AUTH_MODE_SESSION = "SESSION"
        const val AUTH_MODE_DEMO = "DEMO"
        private val MUTATING_METHODS = setOf("POST", "PUT", "PATCH", "DELETE")
    }
}

/** 컨트롤러의 `actor: Actor` 파라미터를 채운다. */
class ActorArgumentResolver : HandlerMethodArgumentResolver {
    override fun supportsParameter(parameter: MethodParameter): Boolean = parameter.parameterType == Actor::class.java

    override fun resolveArgument(
        parameter: MethodParameter,
        mavContainer: ModelAndViewContainer?,
        webRequest: NativeWebRequest,
        binderFactory: WebDataBinderFactory?,
    ): Any = webRequest.getAttribute(ActorInterceptor.ACTOR_ATTRIBUTE, RequestAttributes.SCOPE_REQUEST) ?: throw PlmException.unauthenticated()
}

/** 컨트롤러의 `expected: ExpectedVersion` 파라미터를 If-Match에서 채운다. */
class ExpectedVersionArgumentResolver : HandlerMethodArgumentResolver {
    override fun supportsParameter(parameter: MethodParameter): Boolean = parameter.parameterType == ExpectedVersion::class.java

    override fun resolveArgument(
        parameter: MethodParameter,
        mavContainer: ModelAndViewContainer?,
        webRequest: NativeWebRequest,
        binderFactory: WebDataBinderFactory?,
    ): Any = ExpectedVersion.parse(webRequest.getHeaderValues(HttpHeaders.IF_MATCH)?.joinToString(", "))
}
