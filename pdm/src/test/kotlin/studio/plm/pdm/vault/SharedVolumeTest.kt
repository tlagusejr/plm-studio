package studio.plm.pdm.vault

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.mock.env.MockEnvironment
import org.springframework.mock.web.MockMultipartFile
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.pdm.shared.SharedVolumeSettings
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.UUID

class SharedVolumeTest {
    private val emptyDatabase = VolumeReferences {}

    @TempDir lateinit var temp: Path
    private val privateDir = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"))
    private val root get() = temp.toRealPath().resolve("volume")
    private val settings get() = SharedVolumeSettings(root.toString(), "unit", isolated = true, mysql = false)

    private fun prepare(): SharedVolume {
        Files.createDirectory(root, privateDir)
        Files.createDirectory(root.resolve("staging"), privateDir)
        Files.createDirectory(root.resolve("objects"), privateDir)
        val marker = Files.createFile(root.resolve(".plm-volume"), SharedVolume.stagingMode)
        Files.writeString(marker, "unit\n")
        return SharedVolume(settings)
    }

    @Test
    fun `참조 조회 실패는 준비와 게시를 차단하고 임시본을 남기지 않는다`() {
        val volume = prepare()
        var unavailable = false
        val storage = SharedDocumentStorage(volume, VolumeReferences { check(!unavailable) })
        assertThat(storage.ready()).isTrue()
        unavailable = true
        assertThat(storage.ready()).isFalse()
        assertThatThrownBy { storage.requireWritable() }.isInstanceOf(IllegalStateException::class.java)
        assertThatThrownBy { storage.publish(MockMultipartFile("file", byteArrayOf(1))) {} }
            .isInstanceOf(IllegalStateException::class.java).hasNoCause()
        assertThat(volume.stage).isEmptyDirectory()
        assertThat(volume.objects).isEmptyDirectory()
        unavailable = false
        assertThat(storage.ready()).isTrue()
    }

    @Test
    fun `선언 길이와 실제 길이가 모두 0인 파일은 그대로 게시한다`() {
        val volume = prepare()
        val storage = SharedDocumentStorage(volume, emptyDatabase)
        val published = storage.publish(MockMultipartFile("file", byteArrayOf())) {}
        assertThat(published.size).isZero()
        assertThat(Files.size(volume.objects.resolve(published.key))).isZero()
        assertThat(volume.stage).isEmptyDirectory()
    }

    @Test
    fun `기본 비활성이고 단독 test의 명시적 선택과 prod MySQL만 허용한다`() {
        fun env(vararg profiles: String) = MockEnvironment().apply {
            setActiveProfiles(*profiles)
            setProperty("plm.pdm.volume.provider", "shared")
            setProperty("plm.pdm.volume.root", root.toString())
            setProperty("plm.pdm.volume.id", "unit")
            setProperty("spring.datasource.url", "jdbc:mysql://db/plm")
            setProperty("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver")
        }
        fun test(vararg profiles: String) = env(*profiles).withProperty("plm.pdm.volume.isolated-test", "true")
            .withProperty("spring.datasource.url", "jdbc:h2:mem:isolated")
        assertThat(SharedVolumeSettings.selected(MockEnvironment())).isNull()
        assertThat(SharedVolumeSettings.selected(env("prod", "mysql"))!!.isolated).isFalse()
        assertThat(SharedVolumeSettings.selected(test("test"))!!.isolated).isTrue()
        listOf(
            env(), env("prod"), env("mysql"), env("local"), env("test"), env("prod", "mysql", "test"),
            env("prod", "mysql").withProperty("spring.datasource.url", "jdbc:h2:mem:wrong"),
            test("test", "local"), test("test", "mysql"), test("prod", "mysql"),
            test("test").withProperty("plm.pdm.vault.enabled", "true"),
            test("test").withProperty("plm.pdm.volume.provider", "other"),
            test("test").withProperty("plm.pdm.volume.root", ""),
            test("test").withProperty("plm.pdm.volume.id", ""),
            MockEnvironment().withProperty("plm.pdm.volume.root", root.toString()),
        ).forEach { invalid ->
            assertThatThrownBy { SharedVolumeSettings.selected(invalid) }.isInstanceOf(IllegalStateException::class.java)
                .hasMessageNotContaining(root.toString())
        }
    }

    @Test
    fun `운영은 전용 장치의 정확한 마운트 지점만 허용한다`() {
        val mount = "37 1 8:17 / /srv/plm rw,relatime - ext4 /dev/vdb1 rw"
        fun mounted(vararg lines: String) = SharedVolume.dedicatedMount(Path.of("/srv/plm"), lines.asSequence())
        assertThat(mounted(mount)).isTrue()
        assertThat(mounted()).isFalse()
        assertThat(mounted(mount.replace(" / ", " /sub "))).isFalse()
        assertThat(mounted(mount.replace("ext4", "tmpfs"))).isFalse()
        assertThat(mounted(mount.replace("rw,", "ro,"))).isFalse()
        assertThat(mounted(mount, mount.replace("/srv/plm", "/srv/plm/objects"))).isFalse()
        prepare()
        assertThatThrownBy { SharedVolume(SharedVolumeSettings(root.toString(), "unit", false, true)) }.isInstanceOf(IllegalStateException::class.java)
    }

    @Test
    fun `경로를 만들지 않으며 링크와 쓰기 불가 및 표식 소실은 거절한다`() {
        assertThatThrownBy { SharedVolume(settings) }.isInstanceOf(IOException::class.java)
        assertThat(root).doesNotExist()
        val volume = prepare()
        val storage = SharedDocumentStorage(volume, emptyDatabase)
        assertThat(storage.ready()).isTrue()
        val alias = Files.createSymbolicLink(temp.resolve("alias"), root)
        listOf(alias.toString(), "/", "relative", root.resolve("../volume").toString()).forEach { path ->
            assertThatThrownBy { SharedVolume(SharedVolumeSettings(path, "unit", true, false)) }.isInstanceOf(IllegalStateException::class.java)
        }
        Files.setPosixFilePermissions(volume.stage, PosixFilePermissions.fromString("r-x------"))
        assertThat(storage.ready()).isFalse()
        Files.setPosixFilePermissions(volume.stage, privateDir.value())
        val old = Files.move(volume.stage, root.resolve("moved"))
        Files.createSymbolicLink(volume.stage, old)
        assertThat(storage.ready()).isFalse()
        Files.delete(volume.stage)
        Files.move(old, volume.stage)
        val marker = root.resolve(".plm-volume")
        Files.writeString(marker, "wrong\n")
        assertThat(storage.ready()).isFalse()
        Files.delete(marker)
        assertThat(storage.ready()).isFalse()
        Files.createSymbolicLink(marker, Files.writeString(root.resolve("other"), "unit\n"))
        assertThat(storage.ready()).isFalse()
    }

    @Test
    fun `임시본 또는 원본 이름이 겹치면 상대 파일과 디렉터리를 보존한다`() {
        val volume = prepare()
        val id = UUID.randomUUID()
        val storage = SharedDocumentStorage(volume, emptyDatabase) { id }
        for (path in listOf(volume.stage.resolve("$id.tmp"), volume.objects.resolve("$id.bin"))) {
            Files.writeString(path, "existing")
            fun collide() {
                assertThatThrownBy { storage.publish(MockMultipartFile("file", byteArrayOf(1))) {} }
                    .isInstanceOf(IllegalStateException::class.java).hasMessageNotContaining(id.toString()).hasNoCause()
            }
            collide()
            assertThat(Files.readString(path)).isEqualTo("existing")
            Files.delete(path)
            Files.createDirectory(path)
            collide()
            assertThat(path).isDirectory()
            Files.delete(path)
        }
        assertThat(volume.stage).isEmptyDirectory()
        assertThat(volume.objects).isEmptyDirectory()
    }

    @Test
    fun `실제 길이가 제한을 넘거나 스트림이 끊기면 임시본도 정리한다`() {
        val volume = prepare()
        val storage = SharedDocumentStorage(volume, emptyDatabase)
        fun upload(fail: Boolean) = object : MockMultipartFile("file", byteArrayOf(0)) {
            override fun getBytes(): ByteArray = error("전체 읽기 금지")
            override fun getInputStream() = object : InputStream() {
                var count = 0
                override fun read(): Int = error("버퍼 읽기만 허용")
                override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
                    if (fail && count > 0) throw IOException(root.toString())
                    count += length
                    return length
                }
            }
        }
        for (fail in listOf(true, false)) {
            assertThatThrownBy { storage.publish(upload(fail)) {} }.isInstanceOfSatisfying(PlmException::class.java) {
                assertThat(it.violations.single().code).isEqualTo(if (fail) ViolationCode.INVALID_FORMAT else ViolationCode.FILE_TOO_LARGE)
                assertThat(it.message).doesNotContain(root.toString())
            }
            assertThat(volume.objects).isEmptyDirectory()
            assertThat(volume.stage).isEmptyDirectory()
        }
    }

    @Test
    fun `검증한 핸들을 다시 쓰며 롤백 시 교체된 파일은 건드리지 않는다`() {
        val volume = prepare()
        val storage = SharedDocumentStorage(volume, emptyDatabase)
        val file = storage.publish(MockMultipartFile("file", byteArrayOf(42))) {}
        val path = volume.objects.resolve(file.key)
        val body = storage.openVerified(file.key) { assertThat(it.head(1)).containsExactly(42) }
        Files.move(path, root.resolve("before"))
        Files.write(path, byteArrayOf(9))
        assertThat(body.stream.use { it.read() }).isEqualTo(42)
        file.rollback()
        assertThat(Files.readAllBytes(path)).containsExactly(9)
        Files.delete(path)
        Files.createSymbolicLink(path, root.resolve("before"))
        assertThatThrownBy { storage.openVerified(file.key) {} }.isInstanceOf(PlmException::class.java)
    }
}
