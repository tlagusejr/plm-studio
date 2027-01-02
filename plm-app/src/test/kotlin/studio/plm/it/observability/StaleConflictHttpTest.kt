package studio.plm.it.observability

import io.micrometer.core.instrument.MeterRegistry
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import studio.plm.app.observability.StaleConflictMetrics
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest

/** 실제 라우팅이 만든 템플릿으로 세는지 확인한다. */
@PdmIntegrationTest
class StaleConflictHttpTest(@Autowired private val metrics: MeterRegistry) : PdmFixture() {
    @Test
    fun `낡은 If-Match는 그대로 409이며 선언된 경로 템플릿으로 한 번 센다`() {
        val scope = newScope()
        val before = count()
        val body = mapOf("number" to "ST-1", "name" to "이름", "unit" to "EA")
        call("POST", "${scope.path}/parts", scope.editor, scope.version - 1, body).expect(409, "STALE_VERSION")
        assertThat(count()).isEqualTo(before + 1)
        write(scope, "POST", "/parts", body, status = 201)
        assertThat(count()).isEqualTo(before + 1)

        val tags = metrics.find(StaleConflictMetrics.METRIC).counters().flatMap { it.id.tags }.map { it.value }
        assertThat(tags).noneMatch { scope.id in it }
    }

    private fun count() = metrics.find(StaleConflictMetrics.METRIC)
        .tag("method", "POST").tag("operation", "/api/v1/pdm/scopes/{scopeId}/parts").counter()?.count() ?: 0.0
}
