package studio.plm.pdm.vault

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.mock.env.MockEnvironment
import org.springframework.mock.web.MockMultipartFile
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.pdm.shared.SharedVolumeSettings
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions

/** 선택한 좁은 쓰기 확인. 다른 문서의 파일 한 건은 막지 않고, 볼륨 전체의 이상과 해당 문서의 이상은 그대로 막는지 본다. */
class RelevantVolumeCheckTest {
    @TempDir lateinit var temp: Path
    private val privateDir = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"))
    private val root get() = temp.toRealPath().resolve("volume")
    private val stored = mutableMapOf<String, MutableList<VolumeReference>>()
    private var fullVisits = 0
    private val references = object : VolumeReferences {
        override fun visit(check: (VolumeReference) -> Unit) {
            fullVisits++
            stored.values.flatten().forEach(check)
        }

        override fun visit(documentIds: Collection<String>, check: (VolumeReference) -> Unit) =
            documentIds.flatMap { stored[it].orEmpty() }.forEach(check)
    }

    private fun prepare(): SharedVolume {
        Files.createDirectory(root, privateDir)
        Files.createDirectory(root.resolve("staging"), privateDir)
        Files.createDirectory(root.resolve("objects"), privateDir)
        Files.writeString(Files.createFile(root.resolve(".plm-volume"), SharedVolume.stagingMode), "unit\n")
        return SharedVolume(SharedVolumeSettings(root.toString(), "unit", isolated = true, mysql = false))
    }

    private fun file() = MockMultipartFile("file", byteArrayOf(1, 2, 3))

    private fun SharedDocumentStorage.store(document: String): Path {
        val published = publish(file(), listOf(document)) {}
        stored.getOrPut(document) { mutableListOf() } += VolumeReference("${stored.size}", published.key, published.size)
        return root.resolve("objects").resolve(published.key)
    }

    private fun assertDamaged(run: () -> Unit) {
        assertThatThrownBy(run).isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(ErrorCode.STORED_FILE_UNAVAILABLE)
            assertThat(it.message).doesNotContain(root.toString(), ".bin", "other")
        }
    }

    @Test
    fun `다른 문서의 누락은 막지 않고 그 문서의 쓰기만 거절한다`() {
        val storage = SharedDocumentStorage(prepare(), references, relevantWrites = true)
        val broken = storage.store("other")
        storage.store("mine")
        Files.delete(broken)

        assertThat(storage.ready()).isTrue()
        storage.requireWritable(listOf("mine"))
        storage.requireWritable(emptyList())
        storage.store("mine")
        assertThat(fullVisits).isZero()

        assertDamaged { storage.requireWritable(listOf("other")) }
        val before = Files.list(root.resolve("objects")).use { it.count() }
        assertDamaged { storage.publish(file(), listOf("other")) {} }
        assertThat(Files.list(root.resolve("objects")).use { it.count() }).isEqualTo(before)
        assertThat(root.resolve("staging")).isEmptyDirectory()
    }

    @Test
    fun `길이나 권한이 바뀐 과거 파일도 그 문서의 쓰기를 막는다`() {
        val storage = SharedDocumentStorage(prepare(), references, relevantWrites = true)
        val first = storage.store("mine")
        storage.store("mine")
        Files.setPosixFilePermissions(first, PosixFilePermissions.fromString("rw-------"))
        assertDamaged { storage.requireWritable(listOf("mine")) }
        Files.write(first, byteArrayOf(1))
        Files.setPosixFilePermissions(first, PosixFilePermissions.fromString("r--------"))
        assertDamaged { storage.requireWritable(listOf("mine")) }
    }

    @Test
    fun `표식이나 쓰기 권한이 사라지면 문서와 무관하게 모두 막는다`() {
        val volume = prepare()
        val storage = SharedDocumentStorage(volume, references, relevantWrites = true)
        storage.store("mine")
        fun assertGlobal() {
            assertThat(storage.ready()).isFalse()
            listOf(emptyList(), listOf("mine")).forEach { ids ->
                assertThatThrownBy { storage.requireWritable(ids) }.isInstanceOf(IllegalStateException::class.java)
                assertThatThrownBy { storage.publish(file(), ids) {} }.isInstanceOf(IllegalStateException::class.java)
            }
        }
        val marker = root.resolve(".plm-volume")
        Files.writeString(marker, "wrong\n")
        assertGlobal()
        Files.writeString(marker, "unit\n")
        assertThat(storage.ready()).isTrue()
        Files.setPosixFilePermissions(volume.stage, PosixFilePermissions.fromString("r-x------"))
        assertGlobal()
        Files.setPosixFilePermissions(volume.stage, privateDir.value())
        assertThat(storage.ready()).isTrue()
    }

    @Test
    fun `참조 조회 실패는 개별 파일의 문제로 바꾸지 않는다`() {
        val failing = object : VolumeReferences {
            override fun visit(check: (VolumeReference) -> Unit) = error("db")
        }
        val storage = SharedDocumentStorage(prepare(), failing, relevantWrites = true)
        assertThatThrownBy { storage.requireWritable(listOf("mine")) }.isInstanceOf(IllegalStateException::class.java)
    }

    @Test
    fun `기본값은 관련 문서를 알려도 전체를 확인한다`() {
        val storage = SharedDocumentStorage(prepare(), references)
        val broken = storage.store("other")
        Files.delete(broken)
        assertThat(storage.ready()).isFalse()
        assertThatThrownBy { storage.requireWritable(listOf("mine")) }.isInstanceOf(IllegalStateException::class.java)
        assertThatThrownBy { storage.publish(file(), listOf("mine")) {} }.isInstanceOf(IllegalStateException::class.java)
    }

    @Test
    fun `쓰기 확인 설정은 full과 relevant만 받고 저장소 선택 없이 쓸 수 없다`() {
        fun selected(value: String?) = SharedVolumeSettings.selected(
            MockEnvironment().apply {
                setActiveProfiles("test")
                setProperty("plm.pdm.volume.provider", "shared")
                setProperty("plm.pdm.volume.root", root.toString())
                setProperty("plm.pdm.volume.id", "unit")
                setProperty("plm.pdm.volume.isolated-test", "true")
                setProperty("spring.datasource.url", "jdbc:h2:mem:isolated")
                value?.let { setProperty("plm.pdm.volume.write-check", it) }
            },
        )!!
        assertThat(selected(null).relevantWrites).isFalse()
        assertThat(selected("full").relevantWrites).isFalse()
        assertThat(selected("relevant").relevantWrites).isTrue()
        listOf("", "none", "RELEVANT", "true").forEach { value ->
            assertThatThrownBy { selected(value) }.isInstanceOf(IllegalStateException::class.java)
        }
        assertThatThrownBy {
            SharedVolumeSettings.selected(MockEnvironment().withProperty("plm.pdm.volume.write-check", "relevant"))
        }.isInstanceOf(IllegalStateException::class.java)
    }
}
