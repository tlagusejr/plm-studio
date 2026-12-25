package studio.plm.core.common

import org.slf4j.MDC

/** 요청 추적·구조화 로그용 MDC 키. plm-app 필터와 인터셉터가 채우고 감사 로그·오류 응답·로그가 읽는다. */
object TraceContext {
    const val MDC_KEY = "traceId"
    const val REQUEST_ID_MDC_KEY = "requestId"
    const val HTTP_METHOD_MDC_KEY = "httpMethod"
    const val REQUEST_PATH_MDC_KEY = "requestPath"
    const val USER_ID_MDC_KEY = "userId"

    val ALL_MDC_KEYS: List<String> = listOf(
        MDC_KEY,
        REQUEST_ID_MDC_KEY,
        HTTP_METHOD_MDC_KEY,
        REQUEST_PATH_MDC_KEY,
        USER_ID_MDC_KEY,
    )

    fun currentTraceId(): String? = MDC.get(MDC_KEY)

    fun currentRequestId(): String? = MDC.get(REQUEST_ID_MDC_KEY)

    fun currentUserId(): String? = MDC.get(USER_ID_MDC_KEY)

    fun setUserId(userId: String) {
        MDC.put(USER_ID_MDC_KEY, userId)
    }

    fun clear() {
        ALL_MDC_KEYS.forEach { MDC.remove(it) }
    }
}
