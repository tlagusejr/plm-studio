package studio.plm.it.observability

import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.dao.OptimisticLockingFailureException
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.web.servlet.HandlerMapping
import studio.plm.app.observability.StaleConflictMetrics
import studio.plm.app.web.GlobalExceptionHandler
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException

/** 실제 버전 충돌만 작업 템플릿별로 세고 요청의 값은 태그에 남기지 않는다. */
class StaleConflictMetricsTest {
    private val registry = SimpleMeterRegistry()
    private val handler = GlobalExceptionHandler(null, StaleConflictMetrics(registry))

    @Test
    fun `버전 충돌은 템플릿으로 묶고 ID와 쿼리를 남기지 않는다`() {
        listOf("secret-id-1", "secret-id-2").forEach { id ->
            val reply = handler.business(PlmException.staleVersion(), request("PUT", "/api/v1/things/$id", "/api/v1/things/{thingId}"))
            assertThat(reply.statusCode.value()).isEqualTo(409)
            assertThat(reply.body!!.code).isEqualTo(ErrorCode.STALE_VERSION)
        }
        val meter = registry.meters.single()
        assertThat(meter.id.name).isEqualTo(StaleConflictMetrics.METRIC)
        assertThat(meter.id.tags.associate { it.key to it.value })
            .isEqualTo(mapOf("method" to "PUT", "operation" to "/api/v1/things/{thingId}"))
        assertThat(count()).isEqualTo(2.0)
    }

    @Test
    fun `커밋 시점 충돌과 감싸인 충돌도 한 번씩 센다`() {
        val request = request("PUT", "/api/v1/things/1", "/api/v1/things/{thingId}")
        listOf(OptimisticLockingFailureException("row"), IllegalStateException(PlmException.staleVersion())).forEach {
            assertThat(handler.fallback(it, request, MockHttpServletResponse())!!.statusCode.value()).isEqualTo(409)
        }
        assertThat(count()).isEqualTo(2.0)
    }

    @Test
    fun `다른 409와 다른 오류는 세지 않는다`() {
        val request = request("PUT", "/api/v1/things/1", "/api/v1/things/{thingId}")
        listOf(PlmException.duplicate("중복"), PlmException.invalidTransition("전이"), PlmException.forbidden(), PlmException.notFound())
            .forEach { handler.business(it, request) }
        assertThat(registry.meters).isEmpty()
    }

    @Test
    fun `템플릿이나 메서드를 모르면 주소 대신 UNKNOWN이다`() {
        handler.business(PlmException.staleVersion(), request("X-CUSTOM", "/api/v1/secret/1?token=abc", null))
        assertThat(registry.meters.single().id.tags.map { it.value }).containsOnly(StaleConflictMetrics.UNKNOWN)
    }

    private fun count() = registry.find(StaleConflictMetrics.METRIC).counters().sumOf { it.count() }

    private fun request(method: String, uri: String, template: String?) = MockHttpServletRequest(method, uri).apply {
        template?.let { setAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE, it) }
    }
}
