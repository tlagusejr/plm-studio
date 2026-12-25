package studio.plm.it.observability

import com.fasterxml.jackson.databind.ObjectMapper
import io.micrometer.core.instrument.MeterRegistry
import org.assertj.core.api.Assertions.assertThat
import org.hamcrest.Matchers.matchesPattern
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.slf4j.MDC
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.boot.actuate.autoconfigure.endpoint.EndpointAutoConfiguration
import org.springframework.boot.actuate.autoconfigure.endpoint.web.WebEndpointAutoConfiguration
import org.springframework.boot.actuate.autoconfigure.endpoint.web.servlet.WebMvcEndpointManagementContextConfiguration
import org.springframework.boot.actuate.autoconfigure.health.HealthEndpointAutoConfiguration
import org.springframework.boot.actuate.autoconfigure.metrics.CompositeMeterRegistryAutoConfiguration
import org.springframework.boot.actuate.autoconfigure.metrics.MetricsAutoConfiguration
import org.springframework.boot.actuate.autoconfigure.metrics.MetricsEndpointAutoConfiguration
import org.springframework.boot.actuate.autoconfigure.metrics.export.prometheus.PrometheusMetricsExportAutoConfiguration
import org.springframework.boot.actuate.autoconfigure.web.server.ManagementContextAutoConfiguration
import org.springframework.boot.autoconfigure.ImportAutoConfiguration
import org.springframework.boot.autoconfigure.jackson.JacksonAutoConfiguration
import org.springframework.boot.autoconfigure.web.servlet.DispatcherServletAutoConfiguration
import org.springframework.boot.autoconfigure.web.servlet.ServletWebServerFactoryAutoConfiguration
import org.springframework.boot.autoconfigure.web.servlet.WebMvcAutoConfiguration
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.boot.logging.LoggingInitializationContext
import org.springframework.boot.logging.LoggingSystem
import org.springframework.boot.test.autoconfigure.actuate.observability.AutoConfigureObservability
import org.springframework.boot.test.context.TestComponent
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.core.env.ConfigurableEnvironment
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.app.config.DemoModeProperties
import studio.plm.app.observability.ActuatorAccessFilter
import studio.plm.app.observability.ObservabilityProperties
import studio.plm.app.observability.RequestLoggingFilter
import studio.plm.app.observability.RuntimeEventRingBuffer
import studio.plm.app.web.ApiErrorController
import studio.plm.app.web.GlobalExceptionHandler
import studio.plm.app.web.TraceIdFilter
import studio.plm.core.common.TraceContext
import studio.plm.it.core.CoreIntegrationTest
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Clock

@CoreIntegrationTest
@AutoConfigureObservability
@ExtendWith(OutputCaptureExtension::class)
@TestPropertySource(
    properties = [
        "plm.demo-mode.enabled=true",
        "plm.demo-mode.seed=true",
        "plm.observability.slow-request-threshold-ms=40",
        "plm.observability.metrics-token=test-metrics-secret-token",
    ],
)
@Import(ObservabilityHttpTest.ProbeController::class)
class ObservabilityHttpTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val ringBuffer: RuntimeEventRingBuffer,
    @Autowired private val requestLoggingFilter: RequestLoggingFilter,
    @Autowired private val meterRegistry: MeterRegistry,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val testEnvironment: ConfigurableEnvironment,
) {
    @TestComponent
    @RestController
    class ProbeController {
        @GetMapping("/api/v1/it/observability/mdc")
        fun mdc(): Map<String, String?> = mapOf(
            "traceId" to MDC.get(TraceContext.MDC_KEY),
            "requestId" to MDC.get(TraceContext.REQUEST_ID_MDC_KEY),
            "httpMethod" to MDC.get(TraceContext.HTTP_METHOD_MDC_KEY),
            "requestPath" to MDC.get(TraceContext.REQUEST_PATH_MDC_KEY),
            "userId" to MDC.get(TraceContext.USER_ID_MDC_KEY),
        )

        @GetMapping("/api/v1/it/observability/slow")
        fun slow(): Map<String, String> {
            Thread.sleep(60)
            return mapOf("status" to "ok")
        }

        @GetMapping("/api/v1/it/observability/boom")
        fun boom(): Nothing = throw IllegalStateException("internal password=topsecret sql=select * from secret")
    }

    @BeforeEach
    fun resetBuffer() {
        ringBuffer.clear()
    }

    @Test
    fun `X-Trace-Id는 항상 서버 UUID 36자이고 X-Request-Id는 안전한 패턴만 채택하며 MDC를 정리한다`() {
        val validRes = mvc.get("/api/v1/it/observability/mdc") {
            header("X-Demo-User", "admin")
            header("X-Trace-Id", "client-forged-trace-id")
            header("X-Request-Id", "req.order_2026-001")
        }.andExpect {
            status { isOk() }
            header { string("X-Trace-Id", matchesPattern("[0-9a-f-]{36}")) }
            header { string("X-Request-Id", "req.order_2026-001") }
        }.andReturn().response

        val traceId = validRes.getHeader("X-Trace-Id")!!
        assertThat(traceId).isNotEqualTo("client-forged-trace-id")
        val body = mapper.readTree(validRes.contentAsString)
        assertThat(body["traceId"].asText()).isEqualTo(traceId)
        assertThat(body["requestId"].asText()).isEqualTo("req.order_2026-001")
        assertThat(body["httpMethod"].asText()).isEqualTo("GET")
        assertThat(body["requestPath"].asText()).isEqualTo("/api/v1/it/observability/mdc")
        assertThat(body["userId"].asText()).isNotBlank()

        // 요청 종료 후 MDC 5개 키가 모두 비워져야 한다.
        TraceContext.ALL_MDC_KEYS.forEach { key ->
            assertThat(MDC.get(key)).describedAs("MDC key $key must be cleared").isNull()
        }

        // 악성/규격 외 X-Request-Id는 차단하고 서버 발급 traceId로 대체한다.
        listOf(
            "bad\r\ninjected: true",
            "has space",
            "bad/slash",
            "a".repeat(65),
            "",
            "<script>alert(1)</script>",
        ).forEach { malicious ->
            val res = mvc.get("/api/v1/it/observability/mdc") {
                header("X-Demo-User", "admin")
                header("X-Request-Id", malicious)
            }.andExpect {
                status { isOk() }
                header { string("X-Trace-Id", matchesPattern("[0-9a-f-]{36}")) }
            }.andReturn().response

            val issuedTrace = res.getHeader("X-Trace-Id")!!
            assertThat(res.getHeader("X-Request-Id")).describedAs("malicious=$malicious").isEqualTo(issuedTrace)
        }
    }

    @Test
    fun `actuator health는 상태만 공개하고 미노출 actuator 경로는 404다`() {
        listOf("/actuator/health", "/actuator/health/liveness", "/actuator/health/readiness").forEach { path ->
            val res = mvc.get(path) {
                with { req -> req.remoteAddr = "203.0.113.10"; req }
            }.andExpect {
                status { isOk() }
                jsonPath("$.status") { value("UP") }
            }.andReturn().response

            val node = mapper.readTree(res.contentAsString)
            assertThat(node.has("components")).describedAs("$path components").isFalse()
            assertThat(node.has("details")).describedAs("$path details").isFalse()
            if (path != "/actuator/health") {
                assertThat(node.fieldNames().asSequence().toList()).containsExactly("status")
            }
        }

        listOf("/actuator", "/actuator/env", "/actuator/beans", "/actuator/shutdown").forEach { path ->
            mvc.get(path) {
                header("Authorization", "Bearer test-metrics-secret-token")
            }.andExpect {
                status { isNotFound() }
            }
        }
    }

    @Test
    fun `메트릭 엔드포인트는 비루프백 무인증과 X-Forwarded-For 위조를 401로 차단하고 토큰·루프백·ADMIN만 허용한다`() {
        // 비루프백 무인증 -> 401 ApiError JSON
        mvc.get("/actuator/prometheus") {
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isUnauthorized() }
            header { string("X-Trace-Id", matchesPattern("[0-9a-f-]{36}")) }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
            jsonPath("$.traceId") { isNotEmpty() }
            jsonPath("$.violations") { isArray() }
        }

        // X-Forwarded-For: 127.0.0.1 위조 -> 여전히 401
        mvc.get("/actuator/prometheus") {
            header("X-Forwarded-For", "127.0.0.1")
            header("X-Real-IP", "127.0.0.1")
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }

        // /actuator/metrics/** 비루프백 무인증 -> 401
        mvc.get("/actuator/metrics/jvm.memory.used") {
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }

        // 잘못된 토큰 -> 401
        mvc.get("/actuator/prometheus") {
            header("Authorization", "Bearer wrong-token")
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }

        // 일반 사용자(USER) -> 403
        mvc.get("/actuator/prometheus") {
            header("X-Demo-User", "pm")
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isForbidden() }
            jsonPath("$.code") { value("FORBIDDEN") }
        }

        // Authorization: Bearer 토큰 -> 200
        val promRes = mvc.get("/actuator/prometheus") {
            header("Authorization", "Bearer test-metrics-secret-token")
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isOk() }
        }.andReturn().response
        assertThat(promRes.contentAsString).contains("plm_http_slow_requests_total")

        // X-Metrics-Token 헤더 -> 200
        mvc.get("/actuator/metrics/jvm.memory.used") {
            header("X-Metrics-Token", "test-metrics-secret-token")
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isOk() }
            jsonPath("$.name") { value("jvm.memory.used") }
        }

        // 인증된 ADMIN 사용자 -> 200
        mvc.get("/actuator/prometheus") {
            header("X-Demo-User", "admin")
            with { req -> req.remoteAddr = "203.0.113.10"; req }
        }.andExpect {
            status { isOk() }
        }

        // 루프백 IPv4 / IPv6 -> 200
        listOf("127.0.0.1", "::1").forEach { loopback ->
            mvc.get("/actuator/prometheus") {
                with { req -> req.remoteAddr = loopback; req }
            }.andExpect {
                status { isOk() }
            }
        }
    }

    @Test
    fun `prod 프로파일 실기동에서 JSON 로깅 설정과 actuator 보안 경계가 동작한다`(output: CapturedOutput) {
        val token = "prod-scrape-token-98765"
        val prevStructured = System.getProperty("CONSOLE_LOG_STRUCTURED_FORMAT")
        val loggingSystem = LoggingSystem.get(javaClass.classLoader)
        System.clearProperty("CONSOLE_LOG_STRUCTURED_FORMAT")
        loggingSystem.cleanUp()
        try {
            SpringApplicationBuilder(ProdObservabilityWebOnly::class.java).profiles("prod").run(
                "--server.port=0",
                "--server.address=127.0.0.1",
                "--logging.level.root=WARN",
                "--logging.level.studio.plm.app.observability=INFO",
                "--DB_URL=jdbc:mysql://127.0.0.1:1/none",
                "--DB_USER=u",
                "--DB_PASSWORD=x",
                "--PLM_METRICS_TOKEN=$token",
                "--PLM_ALLOW_LOOPBACK_METRICS=false",
            ).use { context ->
                assertThat(context.environment.getProperty("logging.structured.format.console")).isEqualTo("logstash")
                assertThat(context.environment.getProperty("plm.demo-mode.enabled")).isEqualTo("false")

                val port = context.environment.getProperty("local.server.port")!!
                val client = HttpClient.newHttpClient()

                // /actuator/health -> 200 {"status":"UP"}
                val health = client.send(
                    HttpRequest.newBuilder(URI("http://127.0.0.1:$port/actuator/health")).GET().build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                assertThat(health.statusCode()).isEqualTo(200)
                assertThat(mapper.readTree(health.body())["status"].asText()).isEqualTo("UP")

                // 무인증 + X-Forwarded-For 위조 + X-Demo-User: admin(prod에서 데모 비활성) -> 401 UNAUTHENTICATED ApiError JSON
                val unauth = client.send(
                    HttpRequest.newBuilder(URI("http://127.0.0.1:$port/actuator/prometheus"))
                        .header("X-Forwarded-For", "127.0.0.1")
                        .header("X-Demo-User", "admin")
                        .GET()
                        .build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                assertThat(unauth.statusCode()).isEqualTo(401)
                val errBody = mapper.readTree(unauth.body())
                assertThat(errBody["code"].asText()).isEqualTo("UNAUTHENTICATED")
                assertThat(errBody["traceId"].asText()).matches("[0-9a-f-]{36}")

                // Bearer 토큰 -> 200
                val withToken = client.send(
                    HttpRequest.newBuilder(URI("http://127.0.0.1:$port/actuator/prometheus"))
                        .header("Authorization", "Bearer $token")
                        .GET()
                        .build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                assertThat(withToken.statusCode()).isEqualTo(200)
                assertThat(withToken.body()).contains("plm_http_slow_requests_total")

                // 미노출 /actuator/env -> 404
                val envRes = client.send(
                    HttpRequest.newBuilder(URI("http://127.0.0.1:$port/actuator/env"))
                        .header("Authorization", "Bearer $token")
                        .GET()
                        .build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                assertThat(envRes.statusCode()).isEqualTo(404)

                // prod 콘솔에 Logstash JSON 구조화 로그가 실제 출력되는지 확인한다.
                assertThat(output.out)
                    .contains("\"@timestamp\"")
                    .contains("\"logger_name\":\"studio.plm.app.observability.RequestLoggingFilter\"")
                    .contains("\"traceId\":\"${errBody["traceId"].asText()}\"")
            }
        } finally {
            if (prevStructured == null) {
                System.clearProperty("CONSOLE_LOG_STRUCTURED_FORMAT")
            } else {
                System.setProperty("CONSOLE_LOG_STRUCTURED_FORMAT", prevStructured)
            }
            loggingSystem.cleanUp()
            loggingSystem.beforeInitialize()
            loggingSystem.initialize(LoggingInitializationContext(testEnvironment), null, null)
        }
    }

    @Test
    fun `관리자 모니터링 API는 권한을 구분하고 500 오류와 느린 요청 링버퍼를 반환한다`() {
        // 미인증 401, USER 403
        listOf("/api/v1/admin/monitoring/summary", "/api/v1/admin/monitoring/errors", "/api/v1/admin/monitoring/slow-requests").forEach { path ->
            mvc.get(path).andExpect { status { isUnauthorized() }; jsonPath("$.code") { value("UNAUTHENTICATED") } }
            mvc.get(path) { header("X-Demo-User", "pm") }.andExpect { status { isForbidden() }; jsonPath("$.code") { value("FORBIDDEN") } }
        }

        // 500 오류와 느린 요청 발생
        val boomRes = mvc.get("/api/v1/it/observability/boom") {
            header("X-Demo-User", "pm")
            header("X-Request-Id", "req-boom-1")
        }.andExpect {
            status { isInternalServerError() }
            jsonPath("$.code") { value("INTERNAL_ERROR") }
        }.andReturn().response
        val boomTraceId = boomRes.getHeader("X-Trace-Id")!!

        val beforeSlowCounter = meterRegistry.counter(RequestLoggingFilter.SLOW_REQUEST_METRIC).count()
        val slowRes = mvc.get("/api/v1/it/observability/slow") {
            header("X-Demo-User", "pm")
            header("X-Request-Id", "req-slow-1")
        }.andExpect {
            status { isOk() }
        }.andReturn().response
        val slowTraceId = slowRes.getHeader("X-Trace-Id")!!
        assertThat(meterRegistry.counter(RequestLoggingFilter.SLOW_REQUEST_METRIC).count()).isGreaterThan(beforeSlowCounter)

        // ADMIN 요약 조회
        mvc.get("/api/v1/admin/monitoring/summary") { header("X-Demo-User", "admin") }.andExpect {
            status { isOk() }
            jsonPath("$.status") { value("UP") }
            jsonPath("$.uptimeSeconds") { isNumber() }
            jsonPath("$.jvm.heapUsedBytes") { isNumber() }
            jsonPath("$.jvm.heapMaxBytes") { isNumber() }
            jsonPath("$.jvm.liveThreads") { isNumber() }
            jsonPath("$.dbPool.maxConnections") { isNumber() }
            jsonPath("$.http.totalRequests") { isNumber() }
            jsonPath("$.http.serverErrorRequests") { value(1) }
            jsonPath("$.http.slowRequests") { value(1) }
            jsonPath("$.slowRequestThresholdMs") { value(40) }
        }

        // ADMIN 최근 오류 조회 (원시 비밀값 미노출 검증 포함)
        val errorsRes = mvc.get("/api/v1/admin/monitoring/errors?limit=50") { header("X-Demo-User", "admin") }.andExpect {
            status { isOk() }
            jsonPath("$.items[0].traceId") { value(boomTraceId) }
            jsonPath("$.items[0].requestId") { value("req-boom-1") }
            jsonPath("$.items[0].path") { value("/api/v1/it/observability/boom") }
            jsonPath("$.items[0].status") { value(500) }
            jsonPath("$.items[0].errorCode") { value("INTERNAL_ERROR") }
            jsonPath("$.items[0].exceptionType") { value("IllegalStateException") }
        }.andReturn().response
        assertThat(errorsRes.contentAsString).doesNotContain("topsecret").doesNotContain("select * from secret")

        // ADMIN 최근 느린 요청 조회
        mvc.get("/api/v1/admin/monitoring/slow-requests?limit=50") { header("X-Demo-User", "admin") }.andExpect {
            status { isOk() }
            jsonPath("$.items[0].traceId") { value(slowTraceId) }
            jsonPath("$.items[0].requestId") { value("req-slow-1") }
            jsonPath("$.items[0].path") { value("/api/v1/it/observability/slow") }
            jsonPath("$.items[0].status") { value(200) }
            jsonPath("$.thresholdMs") { value(40) }
        }

        // 잘못된 limit -> 400 INVALID_INPUT
        mvc.get("/api/v1/admin/monitoring/errors?limit=0") { header("X-Demo-User", "admin") }.andExpect {
            status { isBadRequest() }
            jsonPath("$.code") { value("INVALID_INPUT") }
            jsonPath("$.violations[0].field") { value("limit") }
        }
    }

    @Test
    fun `헬스 프로브의 503 응답은 업무 5xx 집계와 오류 링버퍼에 섞이지 않는다`() {
        listOf("/actuator/health", "/actuator/health/readiness").forEach { path ->
            val req = MockHttpServletRequest("GET", path)
            val res = MockHttpServletResponse()
            requestLoggingFilter.doFilter(req, res) { _, response ->
                (response as jakarta.servlet.http.HttpServletResponse).status = 503
            }
        }

        assertThat(ringBuffer.totalRequestCount()).isZero()
        assertThat(ringBuffer.totalServerErrorCount()).isZero()
        assertThat(ringBuffer.recentErrors(50)).isEmpty()
    }
}

/** prod 프로파일 실기동 검증용 DB-less 웹+Actuator 컨텍스트. 컴포넌트 스캔을 피하려고 @Configuration을 붙이지 않는다. */
@ImportAutoConfiguration(
    ServletWebServerFactoryAutoConfiguration::class,
    DispatcherServletAutoConfiguration::class,
    WebMvcAutoConfiguration::class,
    JacksonAutoConfiguration::class,
    EndpointAutoConfiguration::class,
    WebEndpointAutoConfiguration::class,
    WebMvcEndpointManagementContextConfiguration::class,
    ManagementContextAutoConfiguration::class,
    HealthEndpointAutoConfiguration::class,
    MetricsAutoConfiguration::class,
    CompositeMeterRegistryAutoConfiguration::class,
    MetricsEndpointAutoConfiguration::class,
    PrometheusMetricsExportAutoConfiguration::class,
)
@EnableConfigurationProperties(ObservabilityProperties::class, DemoModeProperties::class)
@Import(
    TraceIdFilter::class,
    RequestLoggingFilter::class,
    ActuatorAccessFilter::class,
    RuntimeEventRingBuffer::class,
    GlobalExceptionHandler::class,
    ApiErrorController::class,
)
class ProdObservabilityWebOnly {
    @Bean
    fun utcClock(): Clock = Clock.systemUTC()
}
