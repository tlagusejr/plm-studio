package studio.plm.pdm.vault

import com.sun.security.auth.module.UnixSystem
import studio.plm.pdm.shared.SharedVolumeSettings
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

    init {
        check(root.isAbsolute && root.parent != null && root.normalize() == root && root.toRealPath() == root)
        val temporary = Path.of(System.getProperty("java.io.tmpdir")).toRealPath()
        if (settings.isolated) {
            check(root.startsWith(temporary) && root != temporary)
        } else {
            check(uid != 0L && !root.startsWith(temporary) && !root.startsWith("/tmp") && !root.startsWith("/var/tmp") &&
                !root.startsWith("/run") && !root.startsWith("/dev/shm"))
            check(Files.newBufferedReader(Path.of("/proc/self/mountinfo")).useLines { dedicatedMount(root, it) })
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

        /** Linux mountinfo의 정확한 마운트 지점과 장치 루트만 허용한다. bind 하위 경로·중첩 마운트는 제외한다. */
        fun dedicatedMount(root: Path, lines: Sequence<String>): Boolean {
            val path = root.toString()
            if (!path.matches(Regex("/[A-Za-z0-9_./-]+"))) return false
            var found = false
            for (line in lines) {
                val fields = line.split(' ')
                val target = fields[4]
                if (target.startsWith("$path/")) return false
                if (target != path) continue
                val separator = fields.indexOf("-")
                if (found || fields[3] != "/" || "rw" !in fields[5].split(',') ||
                    fields[separator + 1] !in setOf("ext4", "xfs") || !fields[separator + 2].startsWith("/dev/")) return false
                found = true
            }
            return found
        }
    }
}
