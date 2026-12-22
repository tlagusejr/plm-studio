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
import studio.plm.app.config.DemoModeProperties
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.TraceContext
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import java.util.UUID

/** 요청마다 서버가 traceId를 발급해 MDC와 X-Trace-Id 응답 헤더에 넣는다. 클라이언트 값은 받지 않는다. */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class TraceIdFilter : OncePerRequestFilter() {
    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        val traceId = UUID.randomUUID().toString()
        request.setAttribute(ATTRIBUTE, traceId)
        response.setHeader(HEADER, traceId)
        MDC.put(TraceContext.MDC_KEY, traceId)
        try {
            chain.doFilter(request, response)
        } finally {
            MDC.remove(TraceContext.MDC_KEY)
        }
    }

    companion object {
        const val HEADER = "X-Trace-Id"
        private const val ATTRIBUTE = "studio.plm.traceId"

        /** MDC가 비워진 오류 디스패치에서도 같은 traceId를 돌려준다. */
        fun traceIdOf(request: HttpServletRequest): String =
            TraceContext.currentTraceId() ?: request.getAttribute(ATTRIBUTE) as? String ?: UUID.randomUUID().toString()
    }
}

/**
 * 보호 API의 사용자 확인.
 *
 * 데모 모드에서만 X-Demo-User의 login을 활성 사용자로 해석한다. 꺼져 있으면 운영 인증이 연동되기 전까지
 * 모든 보호 API가 401이다. 업무 트랜잭션 밖에서 끝나므로 쓰기의 첫 SQL에 영향을 주지 않는다.
 */
@Component
class ActorInterceptor(private val demo: DemoModeProperties, private val users: UserService) : HandlerInterceptor {
    override fun preHandle(request: HttpServletRequest, response: HttpServletResponse, handler: Any): Boolean {
        if (!demo.enabled) throw PlmException.unauthenticated()
        val headers = request.getHeaders(DEMO_USER_HEADER).toList()
        val login = headers.singleOrNull()?.takeIf { it.isNotBlank() } ?: throw PlmException.unauthenticated()
        val actor = users.findActiveActor(login) ?: throw PlmException.unauthenticated("활성 사용자가 아닙니다.")
        request.setAttribute(ACTOR_ATTRIBUTE, actor)
        return true
    }

    companion object {
        const val DEMO_USER_HEADER = "X-Demo-User"
        const val ACTOR_ATTRIBUTE = "studio.plm.actor"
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
