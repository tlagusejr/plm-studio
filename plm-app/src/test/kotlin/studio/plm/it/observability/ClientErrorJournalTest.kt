package studio.plm.it.observability

import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.mock.web.MockHttpServletRequest
import studio.plm.app.observability.*
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.time.Clock
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import java.util.zip.GZIPInputStream
import kotlin.io.path.listDirectoryEntries

class ClientErrorJournalTest {
    @TempDir lateinit var dir: Path
    private val mapper = jacksonObjectMapper().findAndRegisterModules()
    private val codec = ClientErrorCodec(mapper)
    private val user = Actor(UUID.randomUUID().toString(), "synthetic", "합성 사용자", SystemRole.ADMIN)
    private val report = ClientErrorReport(ClientErrorKind.JS, ClientScreen.WBS, "dev", ClientErrorName.Error)
    private val now = Instant.now()
    private fun event(i: Long) = ClientErrorEvent(now.plusMillis(i), UUID.randomUUID().toString(), user.userId, report)
    private fun controller(metrics: SimpleMeterRegistry) = ClientErrorController(
        ObservabilityProperties(clientErrorLogDir = dir.toString()), mapper, metrics, Clock.systemUTC(),
    )

    @Test
    fun `회전한 gzip과 현재 JSONL에서 최신순으로 복원하고 총량 기간을 제한한다`() {
        val journal = ClientErrorJournal(dir, codec, fileBytes = 420)
        val first = event(1)
        val second = event(2)
        journal.append(first)
        journal.append(second)
        val compressed = dir.listDirectoryEntries("*.gz").single()
        val line = GZIPInputStream(Files.newInputStream(compressed)).use { it.readAllBytes() }
        assertThat(line).isEqualTo(codec.encode(first))
        assertThat(journal.restore(now, 2) { error("누락") }).containsExactly(second, first)
        Files.setLastModifiedTime(compressed, FileTime.from(now.minus(15, ChronoUnit.DAYS)))
        val other = Files.writeString(dir.resolve("unrelated.gz"), "synthetic")
        journal.append(event(3))
        assertThat(compressed).doesNotExist()
        val tiny = ClientErrorJournal(dir, codec, fileBytes = 420, archiveBytes = 1)
        tiny.append(event(4))
        assertThat(dir.listDirectoryEntries("client-errors-*.gz")).isEmpty()
        assertThat(other).exists()
        val active = dir.resolve("client-errors.jsonl")
        Files.setLastModifiedTime(active, FileTime.from(now.minus(15, ChronoUnit.DAYS)))
        assertThat(tiny.restore(now, 100) { error("누락") }).isEmpty()
        assertThat(active).doesNotExist()
    }

    @Test
    fun `허용 목록 밖의 디스크 값도 거절하고 복원 누락을 집계한다`() {
        val safe = event(1)
        val line = codec.encode(safe).decodeToString()
        Files.writeString(dir.resolve("client-errors.jsonl"), line + line.replace("SCRIPT_FAILED", "SyntheticMarker") + "{\n")
        val metrics = SimpleMeterRegistry()
        val restored = controller(metrics).list(user, 50)
        assertThat(restored.items).containsExactly(safe)
        assertThat(metrics.get("plm.client.errors.reports").tag("result", "dropped").counter().count()).isEqualTo(2.0)
    }

    @Test
    fun `손상된 압축 파일은 현재 파일의 유효한 기록을 가리지 않는다`() {
        val safe = event(1)
        Files.write(dir.resolve("client-errors.jsonl"), codec.encode(safe))
        Files.writeString(dir.resolve("client-errors-${now.toEpochMilli()}-${UUID.randomUUID()}.jsonl.gz"), "invalid")
        val metrics = SimpleMeterRegistry()
        val api = controller(metrics)
        assertThat(api.list(user, 50).items).containsExactly(safe)
        assertThat(metrics.get("plm.client.errors.reports").tag("result", "read_failed").counter().count()).isOne()
    }

    @Test
    fun `심볼릭 링크를 따라가지 않고 기록 실패는 빈 503으로 알린 뒤 정상 복구한다`() {
        val outside = Files.writeString(dir.resolve("unrelated"), "synthetic")
        val active = Files.createSymbolicLink(dir.resolve("client-errors.jsonl"), outside)
        val metrics = SimpleMeterRegistry()
        val api = controller(metrics)
        fun send() = api.report(user, MockHttpServletRequest().apply {
            contentType = "application/json"
            setContent(mapper.writeValueAsBytes(report))
        })
        val failed = send()
        assertThat(failed.statusCode.value()).isEqualTo(503)
        assertThat(failed.body).isNull()
        assertThat(api.list(user, 50)).isEqualTo(ClientErrorList(ClientErrorStorage.FAILED, emptyList()))
        assertThat(Files.readString(outside)).isEqualTo("synthetic")
        assertThat(metrics.get("plm.client.errors.reports").tag("result", "write_failed").counter().count()).isOne()
        Files.delete(active)
        assertThat(send().statusCode.value()).isEqualTo(202)
        val received = api.list(user, 50)
        assertThat(received.storage).isEqualTo(ClientErrorStorage.FILE)
        assertThat(received.items).hasSize(1)
        assertThat(controller(metrics).list(user, 50)).isEqualTo(received)
    }
}
