package studio.plm.pdm.vault

import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.pdm.shared.PdmVaultProperties
import java.io.IOException
import java.io.InputStream
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermission
import java.util.UUID

/**
 * 로컬 전용 문서 저장소. [PdmVaultProperties]만 사용하며 저장 키와 물리 경로는 응답·로그에 내보내지 않는다.
 *
 * 파일은 서버가 발급한 UUID 이름으로만 저장하고, 사용자 파일명은 메타데이터로만 남긴다. 저장 중 실패하면 남긴 임시 파일을 지운다.
 */
@Component
class PdmVaultStorage(private val properties: PdmVaultProperties) {
    private val root: Path
        get() = Paths.get(properties.root).toAbsolutePath().normalize()

    val maxBytes: Long get() = properties.maxFileBytes

    fun requireEnabled() {
        if (!properties.enabled) throw PlmException.notFound("문서 저장소를 사용할 수 없습니다.")
    }

    /** 바이트를 저장하고 서버 내부 키를 돌려준다. 크기 초과는 400 FILE_TOO_LARGE다. */
    fun store(bytes: ByteArray): String {
        requireEnabled()
        if (bytes.size.toLong() > properties.maxFileBytes) {
            throw PlmException.invalidInput(ViolationCode.FILE_TOO_LARGE, "file", "파일은 ${properties.maxFileBytes}바이트까지 저장할 수 있습니다.")
        }
        val base = root
        val key = "${UUID.randomUUID()}.bin"
        val target = base.resolve(key).normalize()
        check(target.parent == base) { "저장 키가 저장 루트를 벗어났습니다." }
        var temp: Path? = null
        try {
            Files.createDirectories(base)
            temp = Files.createTempFile(base, "upload-", ".tmp")
            restrict(temp)
            Files.write(temp, bytes)
            try {
                Files.move(temp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(temp, target, StandardCopyOption.REPLACE_EXISTING)
            }
            temp = null
            restrict(target)
            return key
        } catch (error: IOException) {
            runCatching { temp?.let(Files::deleteIfExists) }
            runCatching { Files.deleteIfExists(target) }
            // 경로를 예외 메시지·로그에 남기지 않도록 원인 메시지를 감추고 새 내부 오류로 던진다.
            throw IllegalStateException("파일을 저장하지 못했습니다.")
        }
    }

    fun load(key: String): ByteArray {
        val file = locate(key)
        return file.open().use {
            try {
                it.readAllBytes()
            } catch (_: IOException) {
                throw PlmException.notFound("파일을 찾을 수 없습니다.")
            }
        }
    }

    /** 내용을 읽지 않고 저장 파일을 찾는다. 크기를 먼저 확인하고 스트림으로 읽을 때 쓴다. */
    fun locate(key: String): StoredFile {
        requireEnabled()
        val path = resolveKey(key)
        if (!Files.isRegularFile(path)) throw PlmException.notFound("파일을 찾을 수 없습니다.")
        val realRoot = runCatching { root.toRealPath() }.getOrNull() ?: throw PlmException.notFound("파일을 찾을 수 없습니다.")
        val real = runCatching { path.toRealPath() }.getOrNull() ?: throw PlmException.notFound("파일을 찾을 수 없습니다.")
        if (!real.startsWith(realRoot)) throw PlmException.notFound("파일을 찾을 수 없습니다.")
        val size = try {
            Files.size(real)
        } catch (_: IOException) {
            throw PlmException.notFound("파일을 찾을 수 없습니다.")
        }
        return StoredFile(size, real)
    }

    /** 확인을 마친 저장 파일. 경로는 밖에 내보내지 않는다. */
    class StoredFile internal constructor(val size: Long, private val path: Path) {
        fun open(): InputStream = try {
            Files.newInputStream(path)
        } catch (_: IOException) {
            throw PlmException.notFound("파일을 찾을 수 없습니다.")
        }
    }

    /** 실패·롤백 정리용. 없는 파일이나 잘못된 키는 조용히 무시한다. */
    fun delete(key: String) {
        val path = runCatching { resolveKey(key) }.getOrNull() ?: return
        runCatching { Files.deleteIfExists(path) }
    }

    private fun resolveKey(key: String): Path {
        if (!KEY.matches(key)) throw PlmException.notFound("파일을 찾을 수 없습니다.")
        val base = root
        val path = base.resolve(key).normalize()
        if (path.parent != base) throw PlmException.notFound("파일을 찾을 수 없습니다.")
        return path
    }

    private fun restrict(path: Path) {
        runCatching {
            if (Files.getFileStore(path).supportsFileAttributeView("posix")) {
                Files.setPosixFilePermissions(path, setOf(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE))
            }
        }
    }

    private companion object {
        val KEY = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.bin$")
    }
}
