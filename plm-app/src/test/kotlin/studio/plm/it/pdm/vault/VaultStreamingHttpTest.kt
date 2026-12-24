package studio.plm.it.pdm.vault

import jakarta.servlet.Filter
import jakarta.servlet.ServletOutputStream
import jakarta.servlet.WriteListener
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import jakarta.servlet.http.HttpServletResponseWrapper
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.context.annotation.Primary
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import org.springframework.test.web.servlet.result.MockMvcResultMatchers.status
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.PdmFileBody
import studio.plm.pdm.part.PartAttachmentService
import studio.plm.pdm.shared.PdmVaultProperties
import studio.plm.pdm.vault.DocumentService
import studio.plm.pdm.vault.PdmVaultStorage
import java.io.IOException
import java.lang.management.ManagementFactory
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** 문서와 PDF 첨부의 본문을 한 번 연 파일로 확인하고 보내는지, 연 파일이 남지 않는지 확인한다. */
@PdmIntegrationTest
@Import(VaultStreamingHttpTest.Doubles::class)
@ExtendWith(OutputCaptureExtension::class)
class VaultStreamingHttpTest : PdmFixture() {
    @Autowired lateinit var vaultProperties: PdmVaultProperties

    @Autowired lateinit var vault: TrackingVault

    @Autowired lateinit var documents: DocumentService

    @Autowired lateinit var attachments: PartAttachmentService

    private lateinit var scope: Scope

    /** 같은 저장 파일을 가리키는 두 내려받기 경로. */
    private inner class Stored(bytes: ByteArray) {
        private val before = storedNames()
        private val documentId = write(
            scope, "POST", "/documents", mapOf("number" to "D-${UUID.randomUUID().toString().take(8)}", "title" to "도면"), scope.editor, 201,
        )["id"].asText()
        private val documentRevisionId = checkin(documentId, bytes)
        val path: Path = Path.of(vaultProperties.root).resolve((storedNames() - before).single())
        private val part = write(
            scope, "POST", "/parts", mapOf("number" to "P-${UUID.randomUUID().toString().take(8)}", "name" to "부품", "unit" to "EA"), scope.editor, 201,
        )
        private val partId = part["id"].asText()
        private val partRevisionId = part["latestRevisionId"].asText()
        private val attachmentId = write(
            scope, "POST", "/parts/$partId/revisions/$partRevisionId/attachments",
            mapOf("documentId" to documentId, "documentRevisionId" to documentRevisionId), scope.editor, 201,
        )["id"].asText()

        private val actor = users.findActiveActor(scope.viewer)!!
        val urls = listOf(
            "${scope.path}/documents/$documentId/revisions/$documentRevisionId/content",
            "${scope.path}/parts/$partId/revisions/$partRevisionId/attachments/$attachmentId/content",
        )
        val opens: List<() -> PdmFileBody> = listOf(
            { documents.download(scope.id, documentId, documentRevisionId, actor).open() },
            { attachments.content(scope.id, partId, partRevisionId, attachmentId, actor).open() },
        )
    }

    @BeforeEach
    fun setUp() {
        scope = newScope()
        vault.opened.clear()
    }

    @Test
    fun `확인한 뒤 같은 경로의 파일을 바꿔치기해도 확인한 내용이 나간다`() {
        val original = pdf("original")
        val swapped = pdf("swapped!")
        assertThat(swapped).hasSameSizeAs(original)

        for (index in 0..1) {
            val stored = Stored(original)
            val body = stored.opens[index]()
            replace(stored.path, swapped)

            assertThat(body.size).isEqualTo(original.size.toLong())
            assertThat(body.stream.use { it.readAllBytes() }).isEqualTo(original)
            // 바뀐 파일은 다음 확인에서 걸린다.
            assertThatThrownBy { stored.opens[index]() }.isInstanceOf(IllegalStateException::class.java)
        }
        assertAllClosed()
    }

    @Test
    fun `크기는 같고 내용만 다른 파일은 보내지 않고 저장 경로를 드러내지 않는다`(output: CapturedOutput) {
        val stored = Stored(pdf("original"))
        replace(stored.path, pdf("swapped!"))

        stored.urls.forEach { url ->
            val reply = call("GET", url, scope.viewer)
            val error = reply.expect(500, "INTERNAL_ERROR")
            assertThat(error.toString()).doesNotContain("swapped!")
            assertThat(error["message"].asText()).contains("다시 시도해도 같으니", "담당자에게 문의하세요")
            assertHidden(stored, error.toString() + reply.raw.headerNames.map(reply.raw::getHeaders))
        }
        assertThat(output.all).contains("기록한 해시와 다릅니다")
        assertHidden(stored, output.all)
        assertAllClosed()
    }

    @Test
    fun `사라진 파일은 404이고 저장 경로를 드러내지 않는다`(output: CapturedOutput) {
        val stored = Stored(pdf("gone"))
        Files.delete(stored.path)

        stored.urls.forEach { url -> assertHidden(stored, call("GET", url, scope.viewer).expect(404, "NOT_FOUND").toString()) }
        assertHidden(stored, output.all)
        assertAllClosed()
    }

    @Test
    fun `전송이 끝나거나 끊기면 연 파일을 닫는다`() {
        val stored = Stored(pdf("x".repeat(256 * 1024)))
        vault.opened.clear()

        stored.urls.forEach { call("GET", it, scope.viewer).expect(200) }
        assertThat(vault.opened).hasSize(2)
        assertAllClosed()

        stored.urls.forEach { url ->
            CUTS.set(0)
            mvc.perform(discarding(url, limit = 1000))
            assertThat(CUTS.get()).describedAs("본문을 쓰다가 끊겨야 한다").isPositive()
        }
        assertThat(vault.opened).hasSize(4)
        assertAllClosed()
    }

    @Test
    fun `문서 내려받기의 헤더와 상태 코드는 그대로이고 범위 요청을 받지 않는다`() {
        val bytes = pdf("headers")
        val url = "/api/v1${Stored(bytes).urls.first()}"

        for (range in listOf(null, "bytes=0-3")) {
            val request = get(url).header("X-Demo-User", scope.viewer)
            range?.let { request.header("Range", it) }
            val response = mvc.perform(request).andReturn().response

            assertThat(response.status).isEqualTo(200)
            assertThat(response.contentType).isEqualTo("application/octet-stream")
            assertThat(response.getHeader("Content-Length")).isEqualTo(bytes.size.toString())
            assertThat(response.getHeader("Content-Disposition")).startsWith("attachment;").contains("filename*=UTF-8''%EB%8F%84%EB%A9%B4.pdf")
            assertThat(response.getHeader("Accept-Ranges")).isNull()
            assertThat(response.contentAsByteArray).isEqualTo(bytes)
        }
    }

    @Test
    fun `큰 파일을 동시에 받아도 내용을 메모리에 쌓지 않는다`() {
        val stored = Stored(ByteArray(20 * 1024 * 1024).also { pdf("big").copyInto(it) })
        // 첫 호출의 클래스 적재·질의 준비 비용은 재지 않는다.
        stored.urls.forEach { mvc.perform(discarding(it)) }

        val pool = Executors.newFixedThreadPool(MEASURE_THREADS)
        try {
            stored.urls.forEach { url ->
                // 캐시를 다시 만드는 일회성 비용은 한 회차에만 섞인다. 내용을 쌓으면 모든 회차가 파일 크기를 넘는다.
                val rounds = (1..3).map { measureOnAllThreads(pool, url) }
                assertThat(rounds.minOf { it.max() }).describedAs("$rounds").isLessThan(2L * 1024 * 1024)
            }
        } finally {
            pool.shutdownNow()
        }
        assertAllClosed()
    }

    /** [pool]의 모든 스레드가 [url]을 동시에 받으며 각자 할당한 힙 바이트. */
    private fun measureOnAllThreads(pool: ExecutorService, url: String): List<Long> {
        val barrier = CyclicBarrier(MEASURE_THREADS)
        return (1..MEASURE_THREADS).map {
            pool.submit(
                Callable {
                    barrier.await(10, TimeUnit.SECONDS)
                    allocatedBytes { mvc.perform(discarding(url)).andExpect(status().isOk) }
                },
            )
        }.map { it.get(60, TimeUnit.SECONDS) }
    }

    /** 응답 본문을 버리는 요청. [limit]바이트를 넘기면 연결이 끊긴 것처럼 실패한다. */
    private fun discarding(url: String, limit: Int = Int.MAX_VALUE) =
        get("/api/v1$url").header("X-Demo-User", scope.viewer).header(LIMIT_HEADER, "$limit")

    /** 이 스레드가 [block]을 실행하며 할당한 힙 바이트. */
    private fun allocatedBytes(block: () -> Unit): Long {
        val threads = ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
        val id = Thread.currentThread().threadId()
        val before = threads.getThreadAllocatedBytes(id)
        block()
        return threads.getThreadAllocatedBytes(id) - before
    }

    /** 열린 파일을 덮어쓰지 않고, 이름을 비운 자리에 새 파일을 놓는다. */
    private fun replace(path: Path, bytes: ByteArray) {
        Files.move(path, path.resolveSibling("${path.fileName}.moved"))
        Files.write(path, bytes)
    }

    private fun assertHidden(stored: Stored, text: String) =
        assertThat(text).doesNotContain(vaultProperties.root, stored.path.fileName.toString())

    private fun assertAllClosed() = assertThat(vault.opened.filter { it.isOpen }).isEmpty()

    private fun checkin(documentId: String, bytes: ByteArray): String {
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val uploaded = upload(
            "${scope.path}/documents/$documentId/checkin", scope.editor, scope.version, MockMultipartFile("file", "도면.pdf", "application/pdf", bytes),
        ).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
        return uploaded["result"]["latestRevisionId"].asText()
    }

    private fun storedNames(): Set<String> {
        val root = Path.of(vaultProperties.root)
        if (!Files.isDirectory(root)) return emptySet()
        return Files.list(root).use { files -> files.map { it.fileName.toString() }.toList().toSet() }
    }

    private fun pdf(label: String): ByteArray = "%PDF-1.7\n% $label\n%%EOF\n".toByteArray()

    /** 연 파일을 모두 기억하는 저장소. */
    class TrackingVault(properties: PdmVaultProperties) : PdmVaultStorage(properties) {
        val opened = CopyOnWriteArrayList<OpenedFile>()

        override fun open(key: String): OpenedFile = super.open(key).also { opened += it }
    }

    @TestConfiguration
    class Doubles {
        @Bean
        @Primary
        fun trackingVault(properties: PdmVaultProperties) = TrackingVault(properties)

        /** [LIMIT_HEADER]가 있으면 본문을 버리고, 그 바이트를 넘기면 연결이 끊긴 것처럼 실패한다. */
        @Bean
        fun discardingFilter() = Filter { request, response, chain ->
            val limit = (request as HttpServletRequest).getHeader(LIMIT_HEADER)?.toInt()
            chain.doFilter(request, if (limit == null) response else DiscardingResponse(response as HttpServletResponse, limit))
        }
    }

    private class DiscardingResponse(response: HttpServletResponse, private val limit: Int) : HttpServletResponseWrapper(response) {
        private val stream = object : ServletOutputStream() {
            private var written = 0

            override fun write(b: Int) {
                if (++written > limit) {
                    CUTS.incrementAndGet()
                    throw IOException("연결이 끊겼습니다.")
                }
            }

            override fun isReady() = true

            override fun setWriteListener(listener: WriteListener) = Unit
        }

        override fun getOutputStream(): ServletOutputStream = stream
    }

    private companion object {
        const val LIMIT_HEADER = "X-Test-Body-Limit"
        const val MEASURE_THREADS = 4

        /** [DiscardingResponse]가 끊은 횟수. */
        val CUTS = AtomicInteger()
    }
}
