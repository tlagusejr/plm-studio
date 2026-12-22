package studio.plm.core.common

import org.slf4j.MDC

/** 요청 추적 ID의 MDC 키. plm-app 필터가 채우고 감사 로그와 오류 응답이 읽는다. */
object TraceContext {
    const val MDC_KEY = "traceId"

    fun currentTraceId(): String? = MDC.get(MDC_KEY)
}
