package studio.plm.it.pdm.vault

import jakarta.servlet.Filter
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.CsvSource
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.SpringBootTest.WebEnvironment
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.boot.test.web.server.LocalServerPort
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.context.annotation.Primary
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.annotation.DirtiesContext
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.it.pdm.PdmFixture
import studio.plm.pdm.api.PdmFileBody
import studio.plm.pdm.shared.PdmVaultProperties
import studio.plm.pdm.vault.PdmVaultStorage
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.Socket
import java.net.SocketException
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Path
import java.time.Duration
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** 내장 톰캣에서 본문을 보내다가 실패했을 때 클라이언트가 받는 바이트와 서버가 남기는 로그를 확인한다. */
@SpringBootTest(
    classes = [PlmStudioApplication::class],
    webEnvironment = WebEnvironment.RANDOM_PORT,
    properties = ["plm.demo-mode.enabled=true", "server.address=127.0.0.1"],
)
@AutoConfigureMockMvc
@ActiveProfiles("test")
// 이 클래스만 쓰는 컨텍스트가 캐시에 남으면 테스트 JVM의 힙을 많이 차지한다. 끝나면 닫는다.
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@Import(SqlCaptureConfiguration::class, VaultTransferFailureTest.Doubles::class)
@ExtendWith(OutputCaptureExtension::class)
class VaultTransferFailureTest : PdmFixture() {
    @LocalServerPort var port = 0

    @Autowired lateinit var vault: BreakingVault

    @Autowired lateinit var vaultProperties: PdmVaultProperties

    private lateinit var scope: Scope

    /** 같은 파일의 문서 내려받기, 품목 PDF 첨부, 품목 STEP 첨부 본문. */
    private lateinit var urls: List<String>
    private lateinit var expectedBytes: List<ByteArray>
    private val bytes = ByteArray(FILE_SIZE) { 'x'.code.toByte() }.also { "%PDF-1.7\n".toByteArray().copyInto(it) }
    private val stepBytes = ByteArray(FILE_SIZE) { 's'.code.toByte() }.also { "ISO-10303-21;\n".toByteArray().copyInto(it) }

    @BeforeEach
    fun setUp() {
        vault.breakAt = null
        scope = newScope()
        val number = UUID.randomUUID().toString().take(8)
        val documentId = write(scope, "POST", "/documents", mapOf("number" to "D-$number", "title" to "도면"), scope.editor, 201)["id"].asText()
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val uploaded = upload(
            "${scope.path}/documents/$documentId/checkin", scope.editor, scope.version, MockMultipartFile("file", "도면.pdf", "application/pdf", bytes),
        ).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
        val documentRevisionId = uploaded["result"]["latestRevisionId"].asText()
        val stepDocumentId = write(scope, "POST", "/documents", mapOf("number" to "S-$number", "title" to "모델"), scope.editor, 201)["id"].asText()
        write(scope, "POST", "/documents/$stepDocumentId/checkout", null)
        val stepUploaded = upload(
            "${scope.path}/documents/$stepDocumentId/checkin", scope.editor, scope.version,
            MockMultipartFile("file", "모델.step", "model/step", stepBytes),
        ).expect(200)
        scope.version = stepUploaded["scopeVersion"].asLong()
        val stepRevisionId = stepUploaded["result"]["latestRevisionId"].asText()
        val part = write(scope, "POST", "/parts", mapOf("number" to "P-$number", "name" to "부품", "unit" to "EA"), scope.editor, 201)
        val attachments = "/parts/${part["id"].asText()}/revisions/${part["latestRevisionId"].asText()}/attachments"
        val attachmentId = write(
            scope, "POST", attachments, mapOf("documentId" to documentId, "documentRevisionId" to documentRevisionId), scope.editor, 201,
        )["id"].asText()
        val stepAttachmentId = write(
            scope, "POST", attachments, mapOf("documentId" to stepDocumentId, "documentRevisionId" to stepRevisionId), scope.editor, 201,
        )["id"].asText()
        urls = listOf(
            "/documents/$documentId/revisions/$documentRevisionId/content",
            "$attachments/$attachmentId/content",
            "$attachments/$stepAttachmentId/content",
        ).map { "/api/v1${scope.path}$it" }
        expectedBytes = listOf(bytes, bytes, stepBytes)
        vault.bodies.clear()
        FINISHED.set(0)
    }

    @ParameterizedTest
    @CsvSource(
        "READ_ERROR, 0, READ_ERROR",
        "READ_ERROR, 1, READ_ERROR",
        "READ_ERROR, 2, READ_ERROR",
        "TRUNCATED, 0, 짧아졌습니다",
        "TRUNCATED, 1, 짧아졌습니다",
        "TRUNCATED, 2, 짧아졌습니다",
    )
    fun `보내다가 파일을 읽지 못하면 오류 문구를 붙이지 않고 연결을 끊는다`(kind: Break, path: Int, logged: String, output: CapturedOutput) {
        vault.breakAt = kind to HALF
        val reply = receive(urls[path])

        assertThat(reply.head).startsWith("HTTP/1.1 200").contains("Content-Length: $FILE_SIZE")
        if (path == 2) {
            assertThat(reply.head).contains("Content-Type: application/octet-stream").contains("Content-Disposition: attachment;")
        }
        assertThat(reply.body.size).isPositive().isLessThanOrEqualTo(HALF)
        assertThat(reply.body).isEqualTo(expectedBytes[path].copyOf(reply.body.size))
        if (kind == Break.READ_ERROR) {
            assertThatThrownBy { client.send(request(urls[path]), HttpResponse.BodyHandlers.ofByteArray()) }.isInstanceOf(IOException::class.java)
        }
        assertClosed()
        assertThat(output.all).contains(" ERROR ", logged).doesNotContain(vaultProperties.root)
    }

    @Test
    fun `보내기 전에 파일을 읽지 못하면 내려받기 헤더 없이 500을 보낸다`(output: CapturedOutput) {
        vault.breakAt = Break.READ_ERROR to 0
        urls.forEach { url ->
            val response = client.send(request(url), HttpResponse.BodyHandlers.ofString())

            assertThat(response.statusCode()).isEqualTo(500)
            val error = mapper.readTree(response.body())
            assertThat(error["code"].asText()).isEqualTo("INTERNAL_ERROR")
            val headers = response.headers()
            assertThat(headers.firstValue("X-Trace-Id")).hasValue(error["traceId"].asText())
            assertThat(headers.firstValue("Content-Type")).hasValue("application/json")
            assertThat(headers.firstValue("Content-Disposition")).isEmpty()
            assertThat(headers.firstValue("Cache-Control")).isEmpty()
            assertThat(response.body() + headers.map()).doesNotContain(vaultProperties.root, "READ_ERROR")
        }
        assertClosed()
        assertThat(output.all).contains(" ERROR ").contains("READ_ERROR").doesNotContain(vaultProperties.root)
    }

    @Test
    fun `받는 쪽이 끊으면 파일을 닫고 서버 오류로 남기지 않는다`(output: CapturedOutput) {
        vault.breakAt = Break.PAUSE to HALF
        urls.forEach { url ->
            vault.resume = CountDownLatch(1)
            Socket("127.0.0.1", port).use { socket ->
                socket.setSoLinger(true, 0)
                socket.getOutputStream().write(rawRequest(url))
                assertThat(socket.getInputStream().readNBytes(1000)).hasSize(1000)
            }
            // 연결이 끊긴 뒤에 나머지 절반을 보내게 한다.
            vault.resume.countDown()
        }
        await { FINISHED.get() == urls.size }
        assertClosed()
        assertThat(vault.bodies).hasSize(urls.size).noneMatch { it.reachedEnd }
        assertThat(output.all).doesNotContain(" ERROR ", "\tat ")

        vault.breakAt = null
        urls.forEachIndexed { index, url ->
            assertThat(client.send(request(url), HttpResponse.BodyHandlers.ofByteArray()).body()).isEqualTo(expectedBytes[index])
        }
        assertClosed()
    }

    private class Reply(val head: String, val body: ByteArray)

    /** 서버가 연결을 닫을 때까지 받은 바이트. 닫지 않으면 시간이 다 돼 실패한다. */
    private fun receive(url: String): Reply = Socket("127.0.0.1", port).use { socket ->
        socket.soTimeout = 10_000
        socket.getOutputStream().write(rawRequest(url))
        val received = ByteArrayOutputStream()
        try {
            socket.getInputStream().transferTo(received)
        } catch (_: SocketException) {
            // RST로 끊겨도 그때까지 받은 바이트로 판정한다.
        }
        val all = received.toByteArray()
        val split = String(all, Charsets.ISO_8859_1).indexOf("\r\n\r\n")
        Reply(String(all, 0, split, Charsets.ISO_8859_1), all.copyOfRange(split + 4, all.size))
    }

    private fun rawRequest(url: String) = "GET $url HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-Demo-User: ${scope.viewer}\r\n\r\n".toByteArray()

    private fun request(url: String) = HttpRequest.newBuilder(URI("http://127.0.0.1:$port$url")).header("X-Demo-User", scope.viewer)
        .timeout(Duration.ofSeconds(10)).build()

    private fun assertClosed() {
        await { vault.bodies.all { it.closed } }
        assertThat(vault.bodies).isNotEmpty()
    }

    private fun await(done: () -> Boolean) {
        val limit = System.nanoTime() + Duration.ofSeconds(10).toNanos()
        while (!done() && System.nanoTime() < limit) Thread.sleep(20)
        assertThat(done()).describedAs("10초 안에 끝나야 한다").isTrue()
    }

    enum class Break { READ_ERROR, TRUNCATED, PAUSE }

    /** 저장 파일의 본문을 [breakAt] 바이트까지 읽으면 그 방법으로 망가뜨리는 저장소. */
    class BreakingVault(private val properties: PdmVaultProperties) : PdmVaultStorage(properties) {
        @Volatile var breakAt: Pair<Break, Int>? = null
        @Volatile var resume = CountDownLatch(0)
        val bodies = CopyOnWriteArrayList<BreakingStream>()

        override fun openVerified(key: String, verify: (OpenedFile) -> Unit): PdmFileBody {
            val body = super.openVerified(key, verify)
            val (kind, at) = breakAt ?: (null to Int.MAX_VALUE)
            val stream = BreakingStream(body.stream, at) {
                when (kind) {
                    Break.READ_ERROR -> throw IOException("READ_ERROR")
                    Break.TRUNCATED -> RandomAccessFile(Path.of(properties.root, key).toFile(), "rw").use { it.setLength(at.toLong()) }
                    else -> resume.await(10, TimeUnit.SECONDS)
                }
            }
            bodies += stream
            return PdmFileBody(body.size, stream)
        }
    }

    class BreakingStream(private val source: InputStream, private var left: Int, private val onBreak: () -> Unit) : InputStream() {
        @Volatile var closed = false
        @Volatile var reachedEnd = false
        private var broken = false

        override fun read(): Int = ByteArray(1).let { if (read(it, 0, 1) < 0) -1 else it[0].toInt() and 0xff }

        override fun read(target: ByteArray, offset: Int, length: Int): Int {
            if (left == 0 && !broken) {
                broken = true
                onBreak()
            }
            return source.read(target, offset, if (broken) length else minOf(length, left)).also {
                if (it < 0) reachedEnd = true else if (!broken) left -= it
            }
        }

        override fun close() {
            source.close()
            closed = true
        }
    }

    @TestConfiguration
    class Doubles {
        @Bean
        @Primary
        fun breakingVault(properties: PdmVaultProperties) = BreakingVault(properties)

        /** 요청 처리가 끝난 횟수를 센다. */
        @Bean
        fun finishedFilter() = Filter { request, response, chain ->
            try {
                chain.doFilter(request, response)
            } finally {
                FINISHED.incrementAndGet()
            }
        }
    }

    private companion object {
        const val FILE_SIZE = 8 * 1024 * 1024
        const val HALF = FILE_SIZE / 2
        val FINISHED = AtomicInteger()
        val client: HttpClient = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build()
    }
}
