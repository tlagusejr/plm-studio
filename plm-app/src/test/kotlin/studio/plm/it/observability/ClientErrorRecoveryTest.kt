package studio.plm.it.observability

import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.mock.web.MockHttpServletRequest
import studio.plm.app.observability.*
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.io.path.listDirectoryEntries

class ClientErrorRecoveryTest {
    @TempDir lateinit var dir: Path
    private val mapper = jacksonObjectMapper().findAndRegisterModules()
    private val user = Actor(UUID.randomUUID().toString(), "synthetic", "합성 사용자", SystemRole.ADMIN)
    private val report = ClientErrorReport(ClientErrorKind.JS, ClientScreen.WBS, "dev", ClientErrorName.Error)
    private val active get() = dir.resolve("client-errors.jsonl")
    private fun controller(clock: Clock = Clock.systemUTC()) = ClientErrorController(
        ObservabilityProperties(clientErrorLogDir = dir.toString()), mapper, SimpleMeterRegistry(), clock,
    )

    private fun ClientErrorController.send(bytes: ByteArray) = report(user, MockHttpServletRequest().apply {
        contentType = "application/json"
        setContent(bytes)
    }).statusCode.value()

    @Test
    fun `완전한 마지막 줄과 손상 꼬리 뒤의 새 접수를 각각 복원한다`() {
        val api = controller()
        assertThat(api.send(mapper.writeValueAsBytes(report))).isEqualTo(202)
        val first = api.list(user, 1).items.single()
        val original = Files.readString(active).trimEnd()
        for (tail in listOf("", "\n{")) {
            Files.writeString(active, original + tail)
            val restarted = controller()
            assertThat(restarted.send(mapper.writeValueAsBytes(report.copy(kind = ClientErrorKind.NETWORK)))).isEqualTo(202)
            val latest = restarted.list(user, 1).items.single()
            assertThat(Files.readString(active)).startsWith(original + tail + "\n")
            assertThat(controller().list(user, 50).items).containsExactly(latest, first)
        }
    }

    @Test
    fun `개행 한 바이트까지 합산해 10 MiB를 넘을 때만 회전한다`() {
        val now = Instant.now()
        val codec = ClientErrorCodec(mapper)
        val event = ClientErrorEvent(now, UUID.randomUUID().toString(), user.userId, report)
        val limit = 10 * 1024 * 1024
        for (extra in 0..1) {
            Files.write(active, ByteArray(limit - codec.encode(event).size - 1 + extra) { 32 })
            Files.setLastModifiedTime(active, FileTime.from(now))
            val journal = ClientErrorJournal(dir, codec)
            journal.append(event)
            assertThat(dir.listDirectoryEntries("*.gz")).hasSize(extra)
            assertThat(Files.size(active)).isEqualTo(if (extra == 0) limit.toLong() else codec.encode(event).size.toLong())
            assertThat(journal.restore(now, 1) {}).containsExactly(event)
        }
    }

    @Test
    fun `UTF-8만 허용하며 원본 바이트 상한이 먼저 적용된다`() {
        val api = controller()
        val text = mapper.writeValueAsString(report)
        for (encoding in listOf(Charsets.UTF_16, Charsets.UTF_16LE, Charsets.UTF_16BE)) {
            val error = assertThrows<PlmException> { api.send(text.toByteArray(encoding)) }
            assertThat(error.code.httpStatus).isEqualTo(400)
        }
        assertThat(api.send(text.padEnd(5000).toByteArray(Charsets.UTF_16))).isEqualTo(413)
        assertThat(api.send(text.toByteArray())).isEqualTo(202)
    }

    @Test
    fun `동시 접수의 최신 한 건은 복원 전후 모두 가장 늦은 수신 시각이다`() {
        val firstRead = CountDownLatch(1)
        val secondDone = CountDownLatch(1)
        val base = Instant.now()
        val ticks = AtomicInteger()
        val clock = object : Clock() {
            override fun getZone() = ZoneOffset.UTC
            override fun withZone(zone: java.time.ZoneId) = error("unused")
            override fun instant(): Instant {
                val tick = ticks.incrementAndGet()
                // 초기 복원, 첫 예약 다음의 첫 수신 시각을 읽고 두 번째 요청이 추월할 기회를 준다.
                if (tick == 3) {
                    firstRead.countDown()
                    secondDone.await(1, TimeUnit.SECONDS)
                }
                return base.plusMillis(tick.toLong())
            }
        }
        val api = controller(clock)
        Executors.newFixedThreadPool(2).use { pool ->
            val first = pool.submit<Int> { api.send(mapper.writeValueAsBytes(report)) }
            assertThat(firstRead.await(5, TimeUnit.SECONDS)).isTrue()
            val second = pool.submit<Int> {
                try { api.send(mapper.writeValueAsBytes(report.copy(kind = ClientErrorKind.NETWORK))) }
                finally { secondDone.countDown() }
            }
            assertThat(first.get()).isEqualTo(202)
            assertThat(second.get()).isEqualTo(202)
        }
        val latest = api.list(user, 2).items.maxBy { it.receivedAt }
        for (service in listOf(api, controller())) assertThat(service.list(user, 1).items).containsExactly(latest)
    }

    @Test
    fun `UTC 날짜 변경은 개행 없는 파일도 회전하고 보관 기한과 총량 경계를 지킨다`() {
        val now = Instant.parse("2026-12-26T00:00:00Z")
        val codec = ClientErrorCodec(mapper)
        val journal = ClientErrorJournal(dir, codec)
        val first = ClientErrorEvent(now.minusSeconds(1), UUID.randomUUID().toString(), user.userId, report)
        val next = first.copy(receivedAt = now, receiptTraceId = UUID.randomUUID().toString())
        Files.writeString(active, codec.encode(first).decodeToString().trimEnd())
        Files.setLastModifiedTime(active, FileTime.from(first.receivedAt))
        journal.append(next)
        assertThat(journal.restore(now, 2) {}).containsExactly(next, first)
        val archive = dir.listDirectoryEntries("*.gz").single()
        Files.setLastModifiedTime(archive, FileTime.from(now.minusSeconds(14 * 86400L)))
        assertThat(journal.maintain(now)).isEmpty()
        assertThat(archive).doesNotExist()
        // 실제 용량을 채워 쓰지 않고 희소 파일의 길이만 바꾼다.
        java.io.RandomAccessFile(archive.toFile(), "rw").use { it.setLength(100L * 1024 * 1024) }
        Files.setLastModifiedTime(archive, FileTime.from(now))
        assertThat(journal.maintain(now)).containsExactly(archive)
        Files.write(archive, byteArrayOf(0), java.nio.file.StandardOpenOption.APPEND)
        Files.setLastModifiedTime(archive, FileTime.from(now))
        assertThat(journal.maintain(now)).isEmpty()
        assertThat(archive).doesNotExist()
    }
}
