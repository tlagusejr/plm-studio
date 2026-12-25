package studio.plm.app.observability

import com.zaxxer.hikari.HikariDataSource
import io.micrometer.core.instrument.MeterRegistry
import org.springframework.beans.factory.ObjectProvider
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import java.lang.management.ManagementFactory
import java.time.Clock
import java.time.Instant
import javax.sql.DataSource
import kotlin.math.round

data class MonitoringSummaryResponse(
    val status: String,
    val generatedAt: Instant,
    val uptimeSeconds: Long,
    val jvm: JvmMetricsView,
    val dbPool: DbPoolMetricsView,
    val http: HttpMetricsView,
    val slowRequestThresholdMs: Long,
    val ringBufferCapacity: Int,
)

data class JvmMetricsView(
    val heapUsedBytes: Long,
    val heapMaxBytes: Long,
    val heapUsagePercent: Double,
    val liveThreads: Int,
    val peakThreads: Int,
    val availableProcessors: Int,
)

data class DbPoolMetricsView(
    val poolName: String?,
    val activeConnections: Int,
    val idleConnections: Int,
    val totalConnections: Int,
    val maxConnections: Int,
    val pendingThreads: Int,
)

data class HttpMetricsView(
    val totalRequests: Long,
    val serverErrorRequests: Long,
    val slowRequests: Long,
    val recentErrorCount: Int,
    val recentSlowRequestCount: Int,
)

data class MonitoringErrorsResponse(
    val items: List<RuntimeErrorEvent>,
    val capacity: Int,
    val totalRecorded: Long,
)

data class MonitoringSlowRequestsResponse(
    val items: List<SlowRequestEvent>,
    val thresholdMs: Long,
    val capacity: Int,
    val totalRecorded: Long,
)

/** ADMIN 전용 운영 모니터링 요약, 최근 5xx 오류, 최근 느린 요청 API. */
@RestController
@RequestMapping("/api/v1/admin/monitoring")
class AdminMonitoringController(
    private val properties: ObservabilityProperties,
    private val ringBuffer: RuntimeEventRingBuffer,
    private val dataSourceProvider: ObjectProvider<DataSource>,
    private val meterRegistry: MeterRegistry,
    private val clock: Clock,
) {

    @GetMapping("/summary")
    fun summary(actor: Actor): MonitoringSummaryResponse {
        requireAdmin(actor)
        val memory = ManagementFactory.getMemoryMXBean().heapMemoryUsage
        val heapUsed = memory.used.coerceAtLeast(0L)
        val heapMax = if (memory.max > 0L) memory.max else memory.committed.coerceAtLeast(heapUsed)
        val heapUsagePercent = if (heapMax > 0L) round((heapUsed.toDouble() / heapMax.toDouble()) * 1000.0) / 10.0 else 0.0
        val threads = ManagementFactory.getThreadMXBean()

        return MonitoringSummaryResponse(
            status = "UP",
            generatedAt = Instant.now(clock),
            uptimeSeconds = ManagementFactory.getRuntimeMXBean().uptime / 1000L,
            jvm = JvmMetricsView(
                heapUsedBytes = heapUsed,
                heapMaxBytes = heapMax,
                heapUsagePercent = heapUsagePercent,
                liveThreads = threads.threadCount,
                peakThreads = threads.peakThreadCount,
                availableProcessors = Runtime.getRuntime().availableProcessors(),
            ),
            dbPool = readDbPool(),
            http = HttpMetricsView(
                totalRequests = ringBuffer.totalRequestCount(),
                serverErrorRequests = ringBuffer.totalServerErrorCount(),
                slowRequests = ringBuffer.totalSlowRequestCount(),
                recentErrorCount = ringBuffer.recentErrorCount(),
                recentSlowRequestCount = ringBuffer.recentSlowRequestCount(),
            ),
            slowRequestThresholdMs = properties.slowRequestThresholdMs,
            ringBufferCapacity = ringBuffer.capacity,
        )
    }

    @GetMapping("/errors")
    fun errors(
        actor: Actor,
        @RequestParam(defaultValue = "50") limit: Int,
    ): MonitoringErrorsResponse {
        requireAdmin(actor)
        val validated = validateLimit(limit)
        return MonitoringErrorsResponse(
            items = ringBuffer.recentErrors(validated),
            capacity = ringBuffer.capacity,
            totalRecorded = ringBuffer.totalRecordedErrorCount(),
        )
    }

    @GetMapping("/slow-requests")
    fun slowRequests(
        actor: Actor,
        @RequestParam(defaultValue = "50") limit: Int,
    ): MonitoringSlowRequestsResponse {
        requireAdmin(actor)
        val validated = validateLimit(limit)
        return MonitoringSlowRequestsResponse(
            items = ringBuffer.recentSlowRequests(validated),
            thresholdMs = properties.slowRequestThresholdMs,
            capacity = ringBuffer.capacity,
            totalRecorded = ringBuffer.totalSlowRequestCount(),
        )
    }

    private fun requireAdmin(actor: Actor) {
        if (!actor.isAdmin) {
            throw PlmException.forbidden("관리자만 접근할 수 있습니다.")
        }
    }

    private fun validateLimit(limit: Int): Int {
        if (limit !in 1..MAX_LIMIT) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "limit", "limit는 1~$MAX_LIMIT 사이여야 합니다.")
        }
        return limit
    }

    private fun readDbPool(): DbPoolMetricsView {
        val hikari = unwrapHikari(dataSourceProvider.ifAvailable)
        if (hikari != null) {
            val mxBean = hikari.hikariPoolMXBean
            if (mxBean != null) {
                return DbPoolMetricsView(
                    poolName = hikari.poolName,
                    activeConnections = mxBean.activeConnections,
                    idleConnections = mxBean.idleConnections,
                    totalConnections = mxBean.totalConnections,
                    maxConnections = hikari.maximumPoolSize,
                    pendingThreads = mxBean.threadsAwaitingConnection,
                )
            }
            return DbPoolMetricsView(
                poolName = hikari.poolName,
                activeConnections = 0,
                idleConnections = 0,
                totalConnections = 0,
                maxConnections = hikari.maximumPoolSize,
                pendingThreads = 0,
            )
        }
        val active = gaugeInt("hikaricp.connections.active")
        val idle = gaugeInt("hikaricp.connections.idle")
        return DbPoolMetricsView(
            poolName = null,
            activeConnections = active,
            idleConnections = idle,
            totalConnections = gaugeInt("hikaricp.connections").takeIf { it > 0 } ?: (active + idle),
            maxConnections = gaugeInt("hikaricp.connections.max"),
            pendingThreads = gaugeInt("hikaricp.connections.pending"),
        )
    }

    private fun unwrapHikari(dataSource: DataSource?): HikariDataSource? {
        if (dataSource == null) return null
        if (dataSource is HikariDataSource) return dataSource
        return try {
            if (dataSource.isWrapperFor(HikariDataSource::class.java)) {
                dataSource.unwrap(HikariDataSource::class.java)
            } else {
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun gaugeInt(name: String): Int =
        meterRegistry.find(name).gauge()?.value()?.takeIf { !it.isNaN() }?.toInt() ?: 0

    companion object {
        private const val MAX_LIMIT = 500
    }
}
