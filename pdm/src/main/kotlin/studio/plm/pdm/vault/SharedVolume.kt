package studio.plm.pdm.vault

import com.sun.security.auth.module.UnixSystem
import studio.plm.pdm.shared.SharedVolumeSettings
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.READ
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.FileTime
import java.nio.file.attribute.PosixFilePermissions

/** 관리자만 마운트·디렉터리를 바꿀 수 있고, 같은 서비스 UID의 두 슬롯만 파일을 다룬다. */
internal class SharedVolume(private val settings: SharedVolumeSettings) {
    val root: Path = Path.of(settings.root)
    val stage: Path = root.resolve("staging")
    val objects: Path = root.resolve("objects")
    private val marker = root.resolve(".plm-volume")
    private val uid = UnixSystem().uid
    private val expected = (settings.id + "\n").toByteArray()
    private val device: Long
    private val directories: List<Any>
    private val mount: LinuxVolumeMount?

    init {
        check(root.isAbsolute && root.parent != null && root.normalize() == root && root.toRealPath() == root)
        val temporary = Path.of(System.getProperty("java.io.tmpdir")).toRealPath()
        if (settings.isolated) {
            check(settings.bindRoot == null && root.startsWith(temporary) && root != temporary)
            mount = null
        } else {
            check(uid != 0L && !root.startsWith(temporary) && SharedVolumeSettings.canonicalDirectory(root.toString()))
            mount = LinuxVolumeMount(root, settings.bindRoot)
            check(root.device() != root.parent.device())
            // 상위 경로를 통한 교체를 막는다.
            generateSequence(root.parent) { it.parent }.forEach { parent ->
                val attrs = Files.readAttributes(parent, "unix:uid,mode", NOFOLLOW_LINKS)
                check((attrs["uid"] as Number).toLong() in setOf(0L, uid))
                check((attrs["mode"] as Int) and 0b000010010 == 0)
            }
        }
        device = root.device()
        directories = inspect()
    }

    fun verify() {
        if (mount != null) {
            mount.verify()
            check(root.parent.device() != device)
        }
        check(inspect() == directories)
    }

    private fun inspect(): List<Any> {
        check(root.toRealPath() == root)
        val identities = listOf(root, stage, objects).map { path ->
            val attrs = attributes(path, DIRECTORY)
            check(attrs.isDirectory)
            checkNotNull(attrs.fileKey())
        }
        check(attributes(marker, MARKER).isRegularFile)
        check(marker.links() == 1)
        Files.newInputStream(marker, READ, NOFOLLOW_LINKS).use {
            check(it.readNBytes(expected.size + 1).contentEquals(expected))
        }
        return identities
    }

    fun checkObject(path: Path) {
        check(attributes(path, IMMUTABLE).isRegularFile && path.links() == 1)
    }

    private fun attributes(path: Path, permissions: Set<Int>): BasicFileAttributes {
        val attrs = Files.readAttributes(path, "unix:dev,mode,uid", NOFOLLOW_LINKS)
        check((attrs["dev"] as Number).toLong() == device)
        check((attrs["uid"] as Number).toLong() == uid)
        check(((attrs["mode"] as Int) and 0xfff) in permissions)
        return Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
    }

    private fun Path.device() = (Files.getAttribute(this, "unix:dev", NOFOLLOW_LINKS) as Number).toLong()
    private fun Path.links() = (Files.getAttribute(this, "unix:nlink", NOFOLLOW_LINKS) as Number).toInt()

    data class Identity(val key: Any, val created: FileTime)

    fun identity(path: Path): Identity {
        val attrs = Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
        return Identity(checkNotNull(attrs.fileKey()), attrs.creationTime())
    }

    /** 경로가 교체됐거나 볼륨을 확인할 수 없으면 남겨서 대조한다. */
    fun discard(path: Path, owned: Identity) {
        runCatching {
            verify()
            if (identity(path) == owned) {
                Files.delete(path)
                sync(path.parent)
            }
        }
    }

    fun sync(directory: Path) = FileChannel.open(directory, READ, NOFOLLOW_LINKS).use { it.force(true) }

    companion object {
        private val DIRECTORY = setOf(0b111000000)
        private val MARKER = setOf(0b100000000, 0b110000000)
        private val IMMUTABLE = setOf(0b100000000)
        val stagingMode = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
        val publishedMode = PosixFilePermissions.fromString("r--------")

        /** 기존 장치 전용 판정은 하위 경로를 허용하지 않는다. */
        fun dedicatedMount(root: Path, lines: Sequence<String>): Boolean =
            LinuxVolumeMount.record(root, null, lines) != null
    }
}

/** 현재 프로세스의 마운트만 검사한다. 같은 디렉터리를 다시 붙여도 마운트 ID가 바뀌면 거부한다. */
internal class LinuxVolumeMount(
    private val target: Path,
    private val bindRoot: String?,
    private val mountInfo: Path = Path.of("/proc/self/mountinfo"),
) {
    private val initial = current()

    fun verify() {
        check(current() == initial) { "공유 저장소 마운트가 변경되었습니다." }
    }

    private fun current(): String = try {
        checkNotNull(Files.newBufferedReader(mountInfo).useLines { record(target, bindRoot, it) }) {
            "공유 저장소 마운트를 확인할 수 없습니다."
        }
    } catch (_: IOException) {
        throw IllegalStateException("공유 저장소 마운트 정보를 읽을 수 없습니다.")
    }

    companion object {
        /** mountinfo 4열은 파일시스템 내부 루트, 5열은 컨테이너의 마운트 지점이다. */
        fun record(target: Path, bindRoot: String?, lines: Sequence<String>): String? {
            val path = target.toString()
            if (!SharedVolumeSettings.canonicalDirectory(path)) return null
            if (bindRoot != null && !SharedVolumeSettings.canonicalDirectory(bindRoot)) return null
            val expected = bindRoot ?: "/"
            var found: String? = null
            for (line in lines) {
                if (path !in line) continue
                val fields = line.split(' ')
                if (fields.size < 10) return null
                if (fields[4].startsWith("$path/")) return null
                if (fields[4] != path) continue
                val separator = fields.indexOf("-")
                if (found != null || fields[3] != expected || separator < 6 || fields.size != separator + 4) return null
                if (fields[separator + 1] !in setOf("ext4", "xfs") || !fields[separator + 2].startsWith("/dev/")) return null
                if ("rw" !in fields[5].split(',') || "rw" !in fields.last().split(',')) return null
                found = line
            }
            return found
        }
    }
}
