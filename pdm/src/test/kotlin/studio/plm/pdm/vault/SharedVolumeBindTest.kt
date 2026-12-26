package studio.plm.pdm.vault

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.mock.env.MockEnvironment
import studio.plm.pdm.shared.SharedVolumeSettings
import java.nio.file.Files
import java.nio.file.Path

class SharedVolumeBindTest {
    private val key = "plm.pdm.volume.bind-root"
    private val origin = "/persistent/app-only"
    private val target = Path.of("/srv/plm")
    private val overlay = "36 25 0:33 / / rw,relatime - overlay overlay rw"
    private val mount = "37 36 8:17 $origin $target rw,relatime shared:14 - ext4 /dev/vdb1 rw"

    private fun prod() = MockEnvironment().apply {
        setActiveProfiles("prod", "mysql")
        setProperty("plm.pdm.volume.provider", "shared")
        setProperty("plm.pdm.volume.root", "/srv/plm")
        setProperty("plm.pdm.volume.id", "example")
        setProperty("spring.datasource.url", "jdbc:mysql://db/plm")
        setProperty("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver")
    }

    @Test
    fun `모호한 원본은 보정하거나 일반 장치로 대체하지 않는다`() {
        listOf(
            "", "/", "/tmp/sub", "/var/tmp/sub", "/dev/shm/sub", "/run/sub", "relative", "//persistent/app-only", "$origin/", "/persistent//dir",
            "$origin/.", "$origin/../other", "$origin name", "$origin\\040name", "$origin\tname", "$origin\nname",
        ).forEach { invalid ->
            assertThatThrownBy { SharedVolumeSettings.selected(prod().withProperty(key, invalid)) }
                .isInstanceOf(IllegalStateException::class.java).hasMessageNotContaining(origin)
        }
    }

    @Test
    fun `공유 설정 누락과 로컬 동시 선택 및 격리 시험의 바인드 선택을 거절한다`() {
        val test = prod().apply {
            setActiveProfiles("test")
            setProperty("plm.pdm.volume.isolated-test", "true")
            setProperty("spring.datasource.url", "jdbc:h2:mem:synthetic")
        }
        listOf(MockEnvironment(), prod().withProperty("plm.pdm.vault.enabled", "true"), test).forEach { env ->
            assertThatThrownBy { SharedVolumeSettings.selected(env.withProperty(key, origin)) }
                .isInstanceOf(IllegalStateException::class.java).hasMessageNotContaining(origin)
        }
    }

    @Test
    fun `장치 루트 기본값을 보존하고 지정한 파일시스템 내부 경로만 정확히 허용한다`() {
        val device = mount.replace(origin, "/")
        val default = checkNotNull(SharedVolumeSettings.selected(prod()))
        val bind = checkNotNull(SharedVolumeSettings.selected(prod().withProperty(key, origin)))
        fun accepted(settings: SharedVolumeSettings, entry: String) =
            LinuxVolumeMount.record(Path.of(settings.root), settings.bindRoot, sequenceOf(overlay, entry)) != null
        assertThat(accepted(default, device)).isTrue()
        assertThat(accepted(default, mount)).isFalse()
        assertThat(accepted(bind, device)).isFalse()
        assertThat(accepted(bind, mount)).isTrue()
        assertThat(accepted(bind, mount.replace("ext4", "xfs"))).isTrue()
        assertThat(bind.toString()).doesNotContain(origin, target.toString())
    }

    @Test
    fun `일반 경로와 다른 원본 및 마운트의 중복 중첩 읽기 전용 오류를 거절한다`() {
        fun rejected(vararg records: String) {
            assertThat(LinuxVolumeMount.record(target, origin, sequenceOf(overlay, *records))).isNull()
        }
        rejected()
        rejected(mount, mount)
        rejected(mount, mount.replace("$target ", "$target/objects "))
        rejected(mount.replace("$target ", "$target/staging "), mount)
        listOf(
            mount.replace(origin, "$origin-other"), mount.replace(origin, "$origin/sub"),
            mount.replace(origin, "/persistent"), mount.replace(origin, "$origin\\040other"),
            mount.replace(target.toString(), "/srv/plm-other"), mount.replace("rw,", "ro,"),
            mount.removeSuffix("rw") + "ro", mount.replace("ext4", "tmpfs"),
            mount.replace("/dev/vdb1", "overlay"), mount.substringBefore(" - "),
        ).forEach { rejected(it) }
        val sibling = mount.replace("$target ", "$target-other ")
        assertThat(LinuxVolumeMount.record(target, origin, sequenceOf(overlay, sibling, mount))).isNotNull()
    }

    @Test
    fun `기동 뒤 마운트 교체와 소실은 같은 경로라도 재검사에서 거절하며 위치를 숨긴다`(@TempDir temp: Path) {
        val info = temp.resolve("mountinfo")
        for (expected in listOf(null, origin)) {
            val entry = mount.replace(origin, expected ?: "/")
            Files.writeString(info, "$overlay\n$entry\n")
            val mounted = LinuxVolumeMount(target, expected, info)
            mounted.verify()
            for (changed in listOf(
                "", entry.replaceFirst("37 ", "42 "), entry.replace("8:17", "8:18"),
                entry.replace("/dev/vdb1", "/dev/vdb2"), entry.replace("rw,", "ro,"),
                entry.replace(" ${expected ?: "/"} ", " /other "), entry + "\n" + entry.replace("$target ", "$target/objects "),
            )) {
                Files.writeString(info, "$overlay\n$changed\n")
                assertThatThrownBy { mounted.verify() }.isInstanceOf(IllegalStateException::class.java)
                    .hasMessageNotContaining(origin).hasMessageNotContaining(target.toString()).hasMessageNotContaining("/dev/")
                    .hasNoCause()
            }
            assertThatThrownBy { LinuxVolumeMount(target, expected, info) }.isInstanceOf(IllegalStateException::class.java)
            Files.delete(info)
            assertThatThrownBy { mounted.verify() }.isInstanceOf(IllegalStateException::class.java)
                .hasMessageNotContaining(info.toString()).hasNoCause()
        }
    }
}
