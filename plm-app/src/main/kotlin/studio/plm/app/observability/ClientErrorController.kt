package studio.plm.app.observability

import com.fasterxml.jackson.databind.ObjectMapper
import io.micrometer.core.instrument.MeterRegistry
import jakarta.annotation.PostConstruct
import jakarta.annotation.PreDestroy
import jakarta.servlet.http.HttpServletRequest
import org.springframework.http.HttpHeaders
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import studio.plm.app.web.TraceIdFilter
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import java.nio.file.Path
import java.time.Clock
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.ceil

enum class ClientErrorStorage { MEMORY, FILE, FAILED }
data class ClientErrorList(val storage: ClientErrorStorage, val items: List<ClientErrorEvent>)

@RestController
class ClientErrorController(
    properties: ObservabilityProperties,
    mapper: ObjectMapper,
    private val metrics: MeterRegistry,
    private val clock: Clock,
) {
    private val codec = ClientErrorCodec(mapper)
    private val journal = properties.clientErrorLogDir.takeIf { it.isNotBlank() }?.let {
        ClientErrorJournal(Path.of(it), codec)
    }
    private var storage = if (journal == null) ClientErrorStorage.MEMORY else ClientErrorStorage.FILE
    private val cleanup = journal?.let {
        Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().daemon().name("client-error-retention").factory())
    }
    private val recent = ArrayDeque<ClientErrorEvent>()
    private val attempts = mutableMapOf<String, ArrayDeque<Attempt>>()
    private data class Attempt(val at: Instant, var cause: ClientErrorReport? = null)

    private fun readFailed() {
        storage = ClientErrorStorage.FAILED
        count("read_failed")
    }

    init {
        if (journal != null) {
            try {
                recent.addAll(journal.restore(clock.instant(), CAPACITY, ::readFailed) { count("dropped") })
            } catch (_: Exception) {
                readFailed()
            }
        }
    }

    @PostConstruct
    fun startCleanup() {
        cleanup?.scheduleWithFixedDelay({
            synchronized(this) {
                try {
                    journal?.maintain(clock.instant())
                } catch (_: Exception) {
                    storage = ClientErrorStorage.FAILED
                    count("cleanup_failed")
                }
            }
        }, 1, 1, TimeUnit.HOURS)
    }

    @PreDestroy
    fun stopCleanup() {
        cleanup?.shutdownNow()
    }

    private fun count(result: String) = metrics.counter("plm.client.errors.reports", "result", result).increment()

    /** 잘못된 요청과 중복도 20회에 포함한다. 활성 키를 밀어내서 제한을 우회하지 않는다. */
    @Synchronized
    private fun reserve(userId: String): Pair<Attempt?, Int> {
        val now = clock.instant()
        val cutoff = now.minusSeconds(60)
        if (attempts.size >= MAX_USERS && userId !in attempts) {
            attempts.values.removeIf { it.last().at <= cutoff }
            if (attempts.size >= MAX_USERS) return null to 60
        }
        val queue = attempts.getOrPut(userId) { ArrayDeque() }
        while (queue.firstOrNull()?.at?.let { it <= cutoff } == true) queue.removeFirst()
        if (queue.size == 20) {
            val waitMs = queue.first().at.plusSeconds(60).toEpochMilli() - now.toEpochMilli()
            return null to ceil(waitMs / 1000.0).toInt().coerceIn(1, 60)
        }
        val attempt = Attempt(now)
        queue.addLast(attempt)
        return attempt to 0
    }

    @PostMapping(CLIENT_ERRORS_PATH)
    fun report(actor: Actor, request: HttpServletRequest): ResponseEntity<Void> {
        val (attempt, retry) = reserve(actor.userId)
        if (attempt == null) {
            count("limited")
            return ResponseEntity.status(429).header(HttpHeaders.RETRY_AFTER, retry.toString()).build()
        }
        val bytes = try {
            if (request.contentLengthLong > MAX_BYTES) null else request.inputStream.readNBytes(MAX_BYTES + 1)
        } catch (_: Exception) {
            invalid()
        }
        if (bytes == null || bytes.size > MAX_BYTES) {
            count("oversized")
            return ResponseEntity.status(413).build()
        }
        if (!request.contentType?.substringBefore(';')?.trim().equals("application/json", true)) invalid()
        val report = codec.decode(bytes, ClientErrorReport::class.java) ?: invalid()
        return record(actor.userId, TraceIdFilter.traceIdOf(request), report, attempt)
    }

    private fun invalid(): Nothing {
        count("invalid")
        throw PlmException.invalidInput("브라우저 오류 보고 형식이 올바르지 않습니다.")
    }

    @Synchronized
    private fun record(userId: String, traceId: String, report: ClientErrorReport, attempt: Attempt): ResponseEntity<Void> {
        val event = ClientErrorEvent(clock.instant(), traceId, userId, report)
        val cause = event.report.copy(originalTraceId = null)
        if (attempts[event.userId]?.any { it.cause == cause && it.at > event.receivedAt.minusSeconds(60) } == true) {
            count("duplicate")
            return ResponseEntity.accepted().build()
        }
        if (journal != null) {
            try {
                journal.append(event)
                storage = ClientErrorStorage.FILE
            } catch (_: Exception) {
                storage = ClientErrorStorage.FAILED
                count("write_failed")
                return ResponseEntity.status(503).build()
            }
        }
        attempt.cause = cause
        if (recent.size == CAPACITY) recent.removeLast()
        recent.addFirst(event)
        metrics.counter("plm.client.errors", "kind", event.report.kind.name).increment()
        return ResponseEntity.accepted().build()
    }

    @Synchronized
    @GetMapping(CLIENT_ERRORS_ADMIN_PATH)
    fun list(actor: Actor, @RequestParam(defaultValue = "50") limit: Int): ClientErrorList {
        if (!actor.isAdmin) throw PlmException.forbidden("관리자만 접근할 수 있습니다.")
        if (limit !in 1..CAPACITY) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "limit", "limit는 1~$CAPACITY 사이여야 합니다.")
        }
        val cutoff = clock.instant().minusSeconds(14 * 86400L)
        return ClientErrorList(storage, recent.takeWhile { it.receivedAt > cutoff }.take(limit))
    }

    companion object {
        const val CLIENT_ERRORS_PATH = "/api/v1/client-errors"
        const val CLIENT_ERRORS_ADMIN_PATH = "/api/v1/admin/monitoring/client-errors"
        private const val MAX_BYTES = 8192
        private const val CAPACITY = 100
        private const val MAX_USERS = 2048
    }
}
