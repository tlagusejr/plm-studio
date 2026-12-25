package studio.plm.app.observability

import org.springframework.stereotype.Component
import java.time.Clock
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

data class RuntimeErrorEvent(
    val occurredAt: Instant,
    val traceId: String,
    val requestId: String,
    val method: String,
    val path: String,
    val status: Int,
    val errorCode: String,
    val exceptionType: String,
    val userId: String?,
)

data class SlowRequestEvent(
    val occurredAt: Instant,
    val traceId: String,
    val requestId: String,
    val method: String,
    val path: String,
    val status: Int,
    val durationMs: Long,
    val userId: String?,
)

/**
 * 최근 5xx 오류와 느린 요청을 고정 크기 원형 버퍼에 보관한다.
 * 요청 본문·헤더·원시 예외 메시지 등 비밀값이나 SQL이 섞일 수 있는 정보는 저장하지 않는다.
 */
@Component
class RuntimeEventRingBuffer(
    properties: ObservabilityProperties,
    private val clock: Clock,
) {
    val capacity: Int = properties.ringBufferSize

    private val errorLock = ReentrantLock()
    private val slowLock = ReentrantLock()
    private val errors = ArrayDeque<RuntimeErrorEvent>(capacity)
    private val slowRequests = ArrayDeque<SlowRequestEvent>(capacity)

    private val totalRequests = AtomicLong(0)
    private val serverErrorRequests = AtomicLong(0)
    private val totalSlowRequests = AtomicLong(0)
    private val totalRecordedErrors = AtomicLong(0)

    fun recordRequest(status: Int, countInTotal: Boolean = true) {
        if (countInTotal) {
            totalRequests.incrementAndGet()
        }
        if (status >= 500) {
            serverErrorRequests.incrementAndGet()
        }
    }

    fun recordError(
        traceId: String,
        requestId: String,
        method: String,
        path: String,
        status: Int,
        errorCode: String,
        exceptionType: String,
        userId: String?,
    ) {
        val event = RuntimeErrorEvent(
            occurredAt = Instant.now(clock),
            traceId = SensitiveDataMasker.sanitizeLogValue(traceId),
            requestId = SensitiveDataMasker.sanitizeLogValue(requestId),
            method = SensitiveDataMasker.sanitizeLogValue(method),
            path = SensitiveDataMasker.sanitizeLogValue(path),
            status = status,
            errorCode = SensitiveDataMasker.sanitizeLogValue(errorCode),
            exceptionType = SensitiveDataMasker.sanitizeLogValue(exceptionType),
            userId = userId?.let(SensitiveDataMasker::sanitizeLogValue)?.ifBlank { null },
        )
        errorLock.withLock {
            if (errors.size >= capacity) {
                errors.removeFirst()
            }
            errors.addLast(event)
        }
        totalRecordedErrors.incrementAndGet()
    }

    fun recordSlowRequest(
        traceId: String,
        requestId: String,
        method: String,
        path: String,
        status: Int,
        durationMs: Long,
        userId: String?,
    ) {
        val event = SlowRequestEvent(
            occurredAt = Instant.now(clock),
            traceId = SensitiveDataMasker.sanitizeLogValue(traceId),
            requestId = SensitiveDataMasker.sanitizeLogValue(requestId),
            method = SensitiveDataMasker.sanitizeLogValue(method),
            path = SensitiveDataMasker.sanitizeLogValue(path),
            status = status,
            durationMs = durationMs,
            userId = userId?.let(SensitiveDataMasker::sanitizeLogValue)?.ifBlank { null },
        )
        slowLock.withLock {
            if (slowRequests.size >= capacity) {
                slowRequests.removeFirst()
            }
            slowRequests.addLast(event)
        }
        totalSlowRequests.incrementAndGet()
    }

    fun recentErrors(limit: Int): List<RuntimeErrorEvent> {
        val count = limit.coerceIn(1, capacity)
        return errorLock.withLock {
            errors.asReversed().take(count)
        }
    }

    fun recentSlowRequests(limit: Int): List<SlowRequestEvent> {
        val count = limit.coerceIn(1, capacity)
        return slowLock.withLock {
            slowRequests.asReversed().take(count)
        }
    }

    fun recentErrorCount(): Int = errorLock.withLock { errors.size }

    fun recentSlowRequestCount(): Int = slowLock.withLock { slowRequests.size }

    fun totalRequestCount(): Long = totalRequests.get()

    fun totalServerErrorCount(): Long = serverErrorRequests.get()

    fun totalRecordedErrorCount(): Long = totalRecordedErrors.get()

    fun totalSlowRequestCount(): Long = totalSlowRequests.get()

    fun clear() {
        errorLock.withLock { errors.clear() }
        slowLock.withLock { slowRequests.clear() }
        totalRequests.set(0)
        serverErrorRequests.set(0)
        totalSlowRequests.set(0)
        totalRecordedErrors.set(0)
    }
}
