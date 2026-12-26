package studio.plm.pdm.vault

import org.springframework.stereotype.Component
import org.springframework.web.multipart.MultipartFile
import studio.plm.core.common.PlmException
import studio.plm.core.common.StoredFileMismatchException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.FileMetaView
import studio.plm.pdm.api.PdmFileBody
import studio.plm.pdm.shared.PdmVaultProperties
import java.io.Closeable
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.channels.Channels
import java.nio.channels.SeekableByteChannel
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.PosixFilePermission
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID

/**
 * 로컬 전용 문서 저장소. [PdmVaultProperties]만 사용하며 저장 키와 물리 경로는 응답·로그에 내보내지 않는다.
 *
 * 파일은 서버가 발급한 UUID 이름으로만 저장하고, 사용자 파일명은 메타데이터로만 남긴다. 저장 중 실패하면 남긴 임시 파일을 지운다.
 */
@Component
class PdmVaultStorage(private val properties: PdmVaultProperties) : DocumentStorage {
    private val root: Path
        get() = Paths.get(properties.root).toAbsolutePath().normalize()

    override val maxBytes: Long get() = properties.maxFileBytes

    override fun requireEnabled() {
        if (!properties.enabled) throw PlmException.notFound("문서 저장소를 사용할 수 없습니다.")
    }

    override fun publish(file: MultipartFile, validateMime: () -> Unit): PublishedFile {
        val bytes = try {
            file.bytes
        } catch (_: IOException) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "file", "파일을 읽을 수 없습니다.")
        }
        if (bytes.size <= maxBytes) validateMime()
        val key = store(bytes)
        return PublishedFile(key, bytes.size.toLong(), HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))) { delete(key) }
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

    /**
     * 저장 파일을 한 번 열어 [verify]로 확인하고, **같은 파일**을 처음부터 읽는 본문을 돌려준다.
     *
     * 확인한 뒤 같은 경로에 다른 파일이 놓여도 확인한 내용이 나간다. 확인에 실패하면 파일을 닫고 예외를 그대로 던진다.
     * 본문의 스트림은 받은 쪽이 닫는다. 보내는 사이 파일이 짧아지면 조용히 끝나지 않고 [IOException]을 던진다.
     */
    override fun openVerified(key: String, verify: (OpenedFile) -> Unit): PdmFileBody = open(key).verified(verify)

    /** 저장 파일을 찾아 연다. 연 쪽이 닫는다. */
    fun open(key: String): OpenedFile {
        requireEnabled()
        val path = resolveKey(key)
        if (!Files.isRegularFile(path)) throw PlmException.notFound("파일을 찾을 수 없습니다.")
        val realRoot = runCatching { root.toRealPath() }.getOrNull() ?: throw PlmException.notFound("파일을 찾을 수 없습니다.")
        val real = runCatching { path.toRealPath() }.getOrNull() ?: throw PlmException.notFound("파일을 찾을 수 없습니다.")
        if (!real.startsWith(realRoot)) throw PlmException.notFound("파일을 찾을 수 없습니다.")
        return try {
            OpenedFile(Files.newByteChannel(real, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS))
        } catch (_: IOException) {
            throw PlmException.notFound("파일을 찾을 수 없습니다.")
        }
    }

    /** 연 채로 여러 번 처음부터 읽을 수 있는 저장 파일. 경로는 밖에 내보내지 않는다. */
    class OpenedFile internal constructor(private val channel: SeekableByteChannel) : Closeable {
        val size: Long get() = channel.size()

        val isOpen: Boolean get() = channel.isOpen

        internal fun verified(verify: (OpenedFile) -> Unit): PdmFileBody {
            try {
                verify(this)
                val size = this.size
                return PdmFileBody(size, WholeStream(stream(), size))
            } catch (error: Throwable) {
                runCatching { close() }.onFailure(error::addSuppressed)
                // 원인 메시지에 경로가 있을 수 있어 넘기지 않는다.
                throw if (error is IOException) PlmException.notFound("파일을 찾을 수 없습니다.") else error
            }
        }

        /** 앞부분 최대 [length]바이트. */
        fun head(length: Int): ByteArray = stream().readNBytes(length)

        /** 저장본이 체크인 때 기록한 해시와 다르면 거절한다. 통째로 올리지 않고 계산하며 메시지에 경로를 넣지 않는다. */
        fun requireRecorded(meta: FileMetaView) {
            if (size != meta.sizeBytes) throw StoredFileMismatchException(meta.id)
            val digest = MessageDigest.getInstance("SHA-256")
            DigestInputStream(stream(), digest).transferTo(OutputStream.nullOutputStream())
            if (HexFormat.of().formatHex(digest.digest()) != meta.sha256) throw StoredFileMismatchException(meta.id)
        }

        /** 처음부터 읽는 스트림. 스트림을 닫으면 파일도 닫힌다. */
        fun stream(): InputStream {
            channel.position(0)
            return Channels.newInputStream(channel)
        }

        override fun close() = channel.close()
    }

    /** [left]바이트를 다 읽기 전에 끝나면 실패하는 스트림. 모자란 본문이 정상으로 끝난 것처럼 보이지 않게 한다. */
    private class WholeStream(source: InputStream, private var left: Long) : FilterInputStream(source) {
        override fun read(): Int = `in`.read().also { count(if (it < 0) -1 else 1) }

        override fun read(target: ByteArray, offset: Int, length: Int): Int = `in`.read(target, offset, length).also(::count)

        override fun skip(n: Long): Long = `in`.skip(n).also { left -= it }

        private fun count(read: Int) {
            if (read < 0 && left > 0) throw IOException("저장된 파일이 읽는 중에 짧아졌습니다.")
            if (read > 0) left -= read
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
