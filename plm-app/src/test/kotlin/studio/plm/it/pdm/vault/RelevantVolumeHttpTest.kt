package studio.plm.it.pdm.vault

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.vault.VolumeInventory
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions

/** `write-check=relevant`를 켠 공유 저장소. 다른 범위의 깨진 문서가 이 범위의 쓰기를 멈추지 않는지 HTTP로 확인한다. */
@PdmIntegrationTest
@ExtendWith(OutputCaptureExtension::class)
class RelevantVolumeHttpTest : PdmFixture() {
    @Autowired lateinit var inventory: VolumeInventory

    private fun files() = Files.list(objects).use { it.toList().toSet() }
    private fun readiness() = mvc.perform(get("/actuator/health/readiness")).andReturn().response.status

    private fun document(scope: Scope): String =
        write(scope, "POST", "/documents", mapOf("number" to "D1", "title" to "도면"), scope.editor, 201)["id"].asText()

    private fun send(scope: Scope, id: String) =
        upload("${scope.path}/documents/$id/checkin", scope.editor, scope.version, MockMultipartFile("file", "a.pdf", "application/pdf", CONTENT))

    private fun checkin(scope: Scope, id: String) {
        write(scope, "POST", "/documents/$id/checkout", null)
        scope.version = send(scope, id).expect(200)["scopeVersion"].asLong()
    }

    @Test
    fun `다른 범위의 누락은 격리하고 해당 문서와 볼륨 이상은 계속 거절한다`(output: CapturedOutput) {
        val hidden = newScope()
        val broken = document(hidden)
        val before = files()
        checkin(hidden, broken)
        val saved = (files() - before).single()
        val moved = Files.move(saved, root.resolve("hidden"))
        val scope = newScope()
        try {
            assertThat(readiness()).isEqualTo(200)
            val mine = document(scope)
            checkin(scope, mine)
            checkin(scope, mine)

            val version = hidden.version
            val reply = call("POST", "${hidden.path}/documents/$broken/checkout", hidden.editor, version).expect(409, "STORED_FILE_UNAVAILABLE")
            call("PUT", "${hidden.path}/documents/$broken", hidden.editor, version, mapOf("title" to "수정")).expect(409, "STORED_FILE_UNAVAILABLE")
            assertThat(get(hidden)["scopeVersion"].asLong()).isEqualTo(version)
            assertThat(get(hidden, "/documents/$broken")["item"]["checkout"].isNull).isTrue()
            val latest = get(hidden, "/documents/$broken")["item"]["latestRevisionId"].asText()
            call("GET", "${hidden.path}/documents/$broken/revisions/$latest/content", hidden.viewer).expect(404)
            assertThat("$reply${output.all}").doesNotContain(saved.fileName.toString(), root.toString())

            assertThat(inventory.inspect().missing).isOne()
            assertThat(inventory.damaged())
                .containsExactly(VolumeInventory.Damage(hidden.id, broken, latest, VolumeInventory.DamageReason.MISSING))

            write(scope, "POST", "/documents/$mine/checkout", null)
            val stored = files()
            Files.writeString(marker, "wrong\n")
            try {
                assertThat(readiness()).isEqualTo(503)
                send(scope, mine).expect(500, "INTERNAL_ERROR")
                assertThat(files()).isEqualTo(stored)
            } finally {
                Files.writeString(marker, "fixture\n")
            }
            assertThat(readiness()).isEqualTo(200)
            send(scope, mine).expect(200)
        } finally {
            Files.move(moved, saved)
        }
        assertThat(inventory.damaged()).isEmpty()
        write(hidden, "POST", "/documents/$broken/checkout", null)
    }

    companion object {
        private val CONTENT = "%PDF-1.4\nfile".toByteArray()
        private val root = Files.createTempDirectory("volume-relevant-").toRealPath()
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
            registry.add("plm.pdm.volume.write-check") { "relevant" }
        }

        @JvmStatic @AfterAll
        fun cleanup() {
            root.toFile().deleteRecursively()
        }
    }
}
