package studio.plm.app.observability

import org.springframework.boot.context.properties.ConfigurationProperties

/**
 * 공통 관측성 설정.
 *
 * @property slowRequestThresholdMs 느린 요청으로 기록할 기준 시간(ms).
 * @property ringBufferSize 최근 5xx 오류와 느린 요청을 각각 보관할 메모리 원형 버퍼 크기.
 * @property metricsToken Prometheus/metrics 접근용 정적 토큰(PLM_METRICS_TOKEN). 비어 있으면 토큰 인증 비활성.
 * @property allowLoopbackMetrics remoteAddr이 루프백(127.0.0.1 / ::1)일 때 메트릭 접근 허용 여부.
 */
@ConfigurationProperties("plm.observability")
data class ObservabilityProperties(
    val slowRequestThresholdMs: Long = 1000L,
    val ringBufferSize: Int = 100,
    val metricsToken: String = "",
    val allowLoopbackMetrics: Boolean = true,
    val clientErrorLogDir: String = "",
) {
    init {
        require(slowRequestThresholdMs > 0) { "plm.observability.slow-request-threshold-ms는 1 이상이어야 합니다." }
        require(ringBufferSize in 1..10_000) { "plm.observability.ring-buffer-size는 1~10000 사이여야 합니다." }
    }
}
