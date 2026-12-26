package studio.plm.it.pdm.vault

import jakarta.servlet.Filter
import jakarta.servlet.ServletOutputStream
import jakarta.servlet.WriteListener
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import jakarta.servlet.http.HttpServletResponseWrapper
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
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
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import org.springframework.test.web.servlet.result.MockMvcResultMatchers.status
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.CoreAuditLogRepository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.PartAttachmentLink
import studio.plm.pdm.part.PartAttachmentService
import studio.plm.pdm.vault.VolumeInventory
import java.io.OutputStream
import java.lang.management.ManagementFactory
import java.nio.file.Files
import java.nio.file.attribute.FileTime
import java.nio.file.attribute.PosixFilePermissions
import java.time.Clock
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@PdmIntegrationTest
class SharedVolumeHttpTest : SharedVolumeContract()

@Import(SharedVolumeContract.Config::class)
@ExtendWith(OutputCaptureExtension::class)
abstract class SharedVolumeContract : PdmFixture() {
    @Autowired lateinit var inventory: VolumeInventory
    @Autowired lateinit var audit: FailingAudit
    @Autowired lateinit var attachments: PartAttachmentService
    private lateinit var scope: Scope
    private lateinit var document: String
    private val path get() = "/documents/$document"
    private val first = "%PDF-1.4\nfirst".toByteArray()

    @BeforeEach
    fun create() {
        scope = newScope()
        document = write(scope, "POST", "/documents", mapOf("number" to "D1", "title" to "도면"), scope.editor, 201)["id"].asText()
    }

    private fun checkout() = write(scope, "POST", "$path/checkout", null)
    private fun send(bytes: ByteArray, login: String = scope.editor) =
        upload(scope.path + "$path/checkin", login, scope.version, MockMultipartFile("file", "part.pdf", "application/pdf", bytes))

    private fun checkin(bytes: ByteArray): String {
        checkout()
        val result = send(bytes).expect(200)
        scope.version = result["scopeVersion"].asLong()
        return result["result"]["latestRevisionId"].asText()
    }

    private fun files() = Files.list(objects).use { it.toList().toSet() }
    private fun actions() = get(scope, "/audit")["items"].map { it["action"].asText() }
    private fun url(revision: String) = scope.path + "$path/revisions/$revision/content"

    @Test
    fun `같은 버전의 체크인은 한 번만 게시하고 나머지는 409다`() {
        checkout()
        val before = files()
        send(first, scope.viewer).expect(403)
        send(first, scope.editor2).expect(403)
        assertThat(files()).isEqualTo(before)
        val results = race({ send(first) }, { send(first) })
        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        results.single { it.status == 409 }.expect(409, "STALE_VERSION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
        assertThat(get(scope, path)["item"]["checkout"].isNull).isTrue()
        assertThat(actions().count { it == "PDM_DOCUMENT_CHECKED_IN" }).isOne()
        assertThat(files() - before).hasSize(1)
        assertThat(root.resolve("staging")).isEmptyDirectory()
    }

    @Test
    fun `감사 기록 직후 실패하면 기존 파일과 버전 및 체크아웃만 남는다`() {
        val revision = checkin(first)
        checkout()
        val before = files()
        val history = get(scope, "$path/revisions")
        val actions = actions()
        audit.fail = true
        try {
            send("second".toByteArray()).expect(500, "INTERNAL_ERROR")
        } finally {
            audit.fail = false
        }
        assertThat(files()).isEqualTo(before)
        assertThat(actions()).isEqualTo(actions)
        assertThat(get(scope, "$path/revisions")).isEqualTo(history)
        assertThat(get(scope, path)["item"]["checkout"]["userId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(call("GET", url(revision), scope.viewer).raw.contentAsByteArray).isEqualTo(first)
    }

    @Test
    fun `표식 소실은 준비만 실패시키고 새 체크인을 거절한다`() {
        checkout()
        val before = files()
        fun health(group: String, code: Int) {
            val response = mvc.perform(get("/actuator/health/$group")).andReturn().response
            assertThat(response.status).isEqualTo(code)
            assertThat(response.contentAsString).doesNotContain(root.toString())
        }
        health("readiness", 200)
        Files.writeString(marker, "wrong\n")
        try {
            health("readiness", 503)
            health("liveness", 200)
            send(first).expect(500)
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(files()).isEqualTo(before)
        } finally {
            Files.writeString(marker, "fixture\n")
        }
        health("readiness", 200)
        send(first).expect(200)
    }

    @Test
    fun `오래된 미참조 후보와 누락만 대조하고 새 파일과 임시본을 삭제하지 않는다`() {
        val before = files()
        checkin(first)
        val saved = (files() - before).single()
        val initial = inventory.inspect()
        val hidden = Files.move(saved, root.resolve("hidden"))
        val candidate = Files.write(objects.resolve("${UUID.randomUUID()}.bin"), first)
        val fresh = Files.write(objects.resolve("${UUID.randomUUID()}.bin"), first)
        val temp = Files.write(root.resolve("staging/interrupted.tmp"), first)
        try {
            for (file in listOf(candidate, temp)) Files.setLastModifiedTime(file, FileTime.from(Instant.EPOCH))
            assertThat(inventory.inspect()).isEqualTo(
                VolumeInventory.Counts(initial.missing + 1, initial.unreferenced + 1, initial.unfinished + 1),
            )
            for (file in listOf(candidate, temp, fresh)) assertThat(Files.readAllBytes(file)).isEqualTo(first)
        } finally {
            Files.move(hidden, saved)
            listOf(candidate, temp, fresh).forEach(Files::delete)
        }
    }

    @Test
    fun `첨부는 고정 개정을 열며 길이와 해시 오류를 목록이나 응답에 노출하지 않는다`(output: CapturedOutput) {
        val before = files()
        val revision = checkin(first)
        val file = (files() - before).single()
        val part = part()
        val list = "/parts/${part.first}/revisions/${part.second}/attachments"
        val link = write(scope, "POST", list, PartAttachmentLink(document, revision), scope.editor, 201)
        val attachment = "${scope.path}$list/${link["id"].asText()}/content"
        checkin("%PDF-1.4\nsecond".toByteArray())
        val urls = listOf(url(revision), attachment)
        for (url in urls) {
            call("GET", url, scope.outsider).expect(403)
            assertThat(call("GET", url, scope.viewer).raw.contentAsByteArray).isEqualTo(first)
        }
        for (bytes in listOf(first + 0, first.clone().also { it[it.lastIndex] = 0 })) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-------"))
            Files.write(file, bytes)
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("r--------"))
            assertThat(get(scope, list)["items"]).hasSize(1)
            for (url in urls) {
                val reply = call("GET", url, scope.viewer).expect(500, "INTERNAL_ERROR")
                assertThat("$reply$link${output.all}").doesNotContain(file.fileName.toString(), root.toString(), "storageKey")
            }
        }
        Files.delete(file)
        try {
            for (url in urls) call("GET", url, scope.viewer).expect(404)
        } finally {
            // 같은 시험 DB의 다음 검사가 이전 개정의 원본까지 확인한다.
            Files.write(file, first, java.nio.file.StandardOpenOption.CREATE_NEW)
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("r--------"))
        }
    }

    @Test
    fun `과거 원본만 사라져도 준비와 게시를 거절하고 복원하면 회복한다`() {
        val before = files()
        val revision = checkin(first)
        val saved = (files() - before).single()
        checkin(first + 1)
        checkout()
        val history = get(scope, "$path/revisions")
        val hidden = Files.move(saved, root.resolve("older"))
        try {
            mvc.perform(get("/actuator/health/readiness")).andExpect(status().isServiceUnavailable)
            send(first).expect(500)
            assertThat(get(scope, "$path/revisions")).isEqualTo(history)
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(files() - before).hasSize(1)
            assertThat(root.resolve("staging")).isEmptyDirectory()
        } finally {
            Files.move(hidden, saved)
        }
        mvc.perform(get("/actuator/health/readiness")).andExpect(status().isOk)
        assertThat(call("GET", url(revision), scope.viewer).raw.contentAsByteArray).isEqualTo(first)
        send(first).expect(200)
    }

    @Test
    fun `멀티파트 길이와 EOF가 다르면 이전 개정과 첨부 및 체크아웃을 유지한다`() {
        val revision = checkin(first)
        val part = part()
        val list = "/parts/${part.first}/revisions/${part.second}/attachments"
        write(scope, "POST", list, PartAttachmentLink(document, revision), scope.editor, 201)
        checkout()
        val before = files()
        val history = get(scope, "$path/revisions")
        val links = get(scope, list)
        val auditBefore = actions()
        fun submit(count: Int) = upload(scope.path + "$path/checkin", scope.editor, scope.version,
            object : MockMultipartFile("file", "part.pdf", "application/pdf", ByteArray(100)) {
                override fun getInputStream() = first.copyOf(count).inputStream()
            })
        for (count in listOf(8, 101, 0, 20 * 1024 * 1024 + 1)) {
            val reply = submit(count)
            val json = reply.expect(400, "INVALID_INPUT")
            assertThat(json["violations"].single()["code"].asText())
                .isEqualTo(if (count > 20 * 1024 * 1024) "FILE_TOO_LARGE" else "INVALID_FORMAT")
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            assertThat(get(scope, path)["item"]["checkout"]["userId"].asText()).isEqualTo(uid(scope.editor))
            assertThat(get(scope, "$path/revisions")).isEqualTo(history)
            assertThat(get(scope, list)).isEqualTo(links)
            assertThat(actions()).isEqualTo(auditBefore)
            assertThat(call("GET", url(revision), scope.viewer).raw.contentAsByteArray).isEqualTo(first)
            assertThat(files()).isEqualTo(before)
            assertThat(root.resolve("staging")).isEmptyDirectory()
        }
        submit(100).expect(200)
        assertThat(files() - before).hasSize(1)
    }

    private fun part(): Pair<String, String> {
        val part = write(scope, "POST", "/parts", mapOf("number" to "P-${UUID.randomUUID().toString().take(8)}", "name" to "부품", "unit" to "EA"), scope.editor, 201)
        return part["id"].asText() to part["latestRevisionId"].asText()
    }

    @Test
    fun `20 MiB 첨부 연결과 본문 할당량 및 동시 다운로드 스레드별 할당량을 제한한다`() {
        val actor = users.findActiveActor(scope.editor)!!
        fun measure(bytes: ByteArray): Triple<Long, Long, List<String>> {
            val revision = checkin(bytes)
            val (id, rev) = part()
            lateinit var attachment: String
            val linkBytes = allocated {
                val result = attachments.link(scope.id, id, rev, actor, scope.version, PartAttachmentLink(document, revision))
                scope.version = result.scopeVersion
                attachment = result.result.id
            }
            val openBytes = allocated {
                val body = attachments.content(scope.id, id, rev, attachment, actor).open()
                assertThat(body.stream.use { it.transferTo(OutputStream.nullOutputStream()) }).isEqualTo(bytes.size.toLong())
            }
            return Triple(linkBytes, openBytes, listOf(url(revision), "${scope.path}/parts/$id/revisions/$rev/attachments/$attachment/content"))
        }
        measure(first)
        val small = measure(first)
        val large = measure(first.copyOf(20 * 1024 * 1024))
        for ((big, base) in listOf(large.first to small.first, large.second to small.second)) {
            assertThat(big).isLessThan(12L * 1024 * 1024)
            assertThat(big - base).isLessThan(4L * 1024 * 1024)
        }
        Executors.newFixedThreadPool(4).use { pool ->
            for (url in large.third) {
                fun download() {
                    mvc.perform(get("/api/v1$url").header("X-Demo-User", scope.viewer).header("X-Discard", "true"))
                        .andExpect(status().isOk)
                }
                download()
                val maxima = List(3) {
                    val barrier = CyclicBarrier(4)
                    List(4) {
                        pool.submit(Callable { barrier.await(10, TimeUnit.SECONDS); allocated { download() } })
                    }.maxOf { it.get(60, TimeUnit.SECONDS) }
                }
                assertThat(maxima.min()).describedAs("$maxima").isLessThan(2L * 1024 * 1024)
            }
        }
    }

    private fun allocated(run: () -> Unit): Long {
        val bean = ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
        val before = bean.currentThreadAllocatedBytes
        run()
        return bean.currentThreadAllocatedBytes - before
    }

    class FailingAudit(logs: CoreAuditLogRepository, clock: Clock) : AuditLogService(logs, clock) {
        var fail = false
        override fun record(actorId: String, scope: ScopeRef, subject: ExternalArtifactRef, action: String, beforeState: String?, afterState: String?) {
            super.record(actorId, scope, subject, action, beforeState, afterState)
            check(!fail || action != "PDM_DOCUMENT_CHECKED_IN") { "시험용 감사 실패" }
        }
    }

    @TestConfiguration
    class Config {
        @Bean @Primary
        fun auditFailure(logs: CoreAuditLogRepository, clock: Clock) = FailingAudit(logs, clock)

        @Bean
        fun discardBody() = Filter { request, response, chain ->
            if ((request as HttpServletRequest).getHeader("X-Discard") == null) {
                chain.doFilter(request, response)
            } else {
                chain.doFilter(request, object : HttpServletResponseWrapper(response as HttpServletResponse) {
                    override fun getOutputStream() = object : ServletOutputStream() {
                        override fun write(b: Int) = Unit
                        override fun write(b: ByteArray, off: Int, len: Int) = Unit
                        override fun isReady() = true
                        override fun setWriteListener(listener: WriteListener) = Unit
                    }
                })
            }
        }
    }

    companion object {
        private val root = Files.createTempDirectory("volume-fixture-").toRealPath()
        private val mode = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"))
        private val objects = Files.createDirectory(root.resolve("objects"), mode)
        private val marker = Files.writeString(root.resolve(".plm-volume"), "fixture\n").also {
            Files.setPosixFilePermissions(it, PosixFilePermissions.fromString("rw-------"))
            Files.createDirectory(root.resolve("staging"), mode)
        }

        @JvmStatic @DynamicPropertySource
        fun settings(registry: DynamicPropertyRegistry) {
            registry.add("plm.pdm.vault.enabled") { "false" }
            registry.add("plm.pdm.volume.provider") { "shared" }
            registry.add("plm.pdm.volume.root") { root.toString() }
            registry.add("plm.pdm.volume.id") { "fixture" }
            registry.add("plm.pdm.volume.isolated-test") { "true" }
        }

        @JvmStatic @AfterAll
        fun cleanup() {
            root.toFile().deleteRecursively()
        }
    }
}
