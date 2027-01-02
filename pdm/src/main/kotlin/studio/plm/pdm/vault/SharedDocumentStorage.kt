package studio.plm.pdm.vault

import org.slf4j.LoggerFactory
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Primary
import org.springframework.web.multipart.MultipartFile
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.pdm.api.PdmFileBody
import studio.plm.pdm.api.PdmVolumeHealth
import studio.plm.pdm.shared.SharedVolumeSettings
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.READ
import java.nio.file.StandardOpenOption.WRITE
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID
import javax.sql.DataSource

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = SharedVolumeSettings.PREFIX, name = ["provider"], havingValue = "shared")
internal class SharedStorageConfiguration {
    @Bean
    @Primary
    fun sharedDocumentStorage(
        settings: SharedVolumeSettings,
        dataSource: DataSource,
        references: VolumeReferences,
    ): SharedDocumentStorage {
        dataSource.connection.use {
            check(it.metaData.databaseProductName == if (settings.mysql) "MySQL" else "H2")
            if (settings.isolated && settings.mysql) check(it.catalog == "plm_test")
        }
        return try {
            SharedDocumentStorage(SharedVolume(settings), references, relevantWrites = settings.relevantWrites).also { check(it.probe()) }
        } catch (_: Exception) {
            throw IllegalStateException("공유 문서 저장소를 초기 검증하지 못했습니다.")
        }
    }
}

internal class SharedDocumentStorage(
    private val volume: SharedVolume,
    private val references: VolumeReferences,
    /** 켜면 쓰기와 준비 상태가 다른 문서의 파일 한 건 때문에 멈추지 않는다. 마운트·표식·쓰기 확인은 그대로다. */
    private val relevantWrites: Boolean = false,
    private val newId: () -> UUID = UUID::randomUUID,
) : DocumentStorage, PdmVolumeHealth {
    override val maxBytes = 20L * 1024 * 1024

    override fun requireEnabled() = storageOperation { volume.verify() }

    override fun requireWritable() {
        check(ready()) { "공유 문서 저장소에 쓸 수 없습니다." }
    }

    override fun requireWritable(documentIds: Collection<String>) {
        if (!relevantWrites) return requireWritable()
        check(volumeWritable()) { "공유 문서 저장소에 쓸 수 없습니다." }
        storageOperation { verifyDocuments(documentIds) }
    }

    override fun ready(): Boolean = if (relevantWrites) volumeWritable() else try {
        verifyReferences()
        probe()
    } catch (_: Exception) {
        false
    }

    private fun verifyReferences() {
        volume.verify()
        references.visit(::verifyReference)
    }

    private fun verifyReference(reference: VolumeReference) {
        val key = checkNotNull(reference.key)
        check(KEY.matches(key))
        val path = volume.objects.resolve(key)
        volume.checkObject(path)
        FileChannel.open(path, READ, NOFOLLOW_LINKS).use { check(it.size() == reference.size) }
    }

    /** 마운트·표식·디렉터리와 실제 쓰기만 본다. 개별 파일의 누락은 여기에서 판정하지 않는다. */
    private fun volumeWritable(): Boolean = try {
        volume.verify()
        probe()
    } catch (_: Exception) {
        false
    }

    /**
     * 이번 쓰기가 다루는 문서의 모든 이력 파일을 확인한다.
     *
     * 파일 확인에 실패하면 볼륨을 다시 확인한다. 볼륨까지 실패하면 전체 장애로 처리하고, 볼륨이 정상이면 그 문서만의 오류로 돌려준다.
     * 메타데이터 조회 실패는 개별 파일의 문제가 아니므로 그대로 전체 오류다.
     */
    private fun verifyDocuments(documentIds: Collection<String>) {
        volume.verify()
        if (documentIds.isEmpty()) return
        var damaged = false
        references.visit(documentIds) { reference ->
            try {
                verifyReference(reference)
            } catch (_: Exception) {
                damaged = true
            }
        }
        volume.verify()
        if (damaged) {
            // 파일 이름과 경로는 남기지 않는다. 문서 ID로 대조 결과와 복구 절차를 찾는다.
            log.warn("문서의 저장 파일이 없거나 기록과 달라 쓰기를 거절했습니다. documentIds={}", documentIds)
            throw PlmException(ErrorCode.STORED_FILE_UNAVAILABLE, "이 문서의 저장 파일을 확인할 수 없어 변경하지 않았습니다. 관리자에게 파일 복구를 요청하세요.")
        }
    }

    // 누락이 있는 경우에도 격리 기동으로 수동 대조를 실행할 수 있어야 한다.
    fun probe(): Boolean {
        val sample = byteArrayOf(42)
        val probe = write(ByteArrayInputStream(sample), ".probe", sample.size.toLong(), recheck = {}) {}
        try {
            val path = volume.objects.resolve(probe.key)
            volume.checkObject(path)
            Files.newInputStream(path, READ, NOFOLLOW_LINKS).use { check(it.readNBytes(2).contentEquals(sample)) }
        } finally {
            probe.rollback()
        }
        return Files.notExists(volume.objects.resolve(probe.key), NOFOLLOW_LINKS)
    }

    override fun publish(file: MultipartFile, validateMime: () -> Unit): PublishedFile = publish(file, ::verifyReferences, validateMime)

    override fun publish(file: MultipartFile, documentIds: Collection<String>, validateMime: () -> Unit): PublishedFile =
        if (relevantWrites) publish(file, { verifyDocuments(documentIds) }, validateMime) else publish(file, validateMime)

    private fun publish(file: MultipartFile, recheck: () -> Unit, validateMime: () -> Unit): PublishedFile = storageOperation {
        val expected = file.size
        val input = try {
            file.inputStream
        } catch (_: IOException) {
            invalidUpload()
        }
        var published: PublishedFile? = null
        try {
            input.use { write(it, ".bin", expected, recheck, validateMime).also { result -> published = result } }
        } catch (error: Throwable) {
            published?.rollback()
            throw error
        }
    }

    /** CREATE_NEW와 link(2)는 모두 이름 충돌 시 실패한다. rename 또는 복사로 대체하지 않는다. */
    private fun write(input: InputStream, suffix: String, expected: Long, recheck: () -> Unit, validateMime: () -> Unit): PublishedFile {
        volume.verify()
        val temp = volume.stage.resolve("${newId()}.tmp")
        val target = volume.objects.resolve("${newId()}$suffix")
        val digest = MessageDigest.getInstance("SHA-256")
        var length = 0L
        var owned: SharedVolume.Identity? = null
        var linked: SharedVolume.Identity? = null
        try {
            FileChannel.open(temp, setOf(CREATE_NEW, WRITE, NOFOLLOW_LINKS), SharedVolume.stagingMode).use { out ->
                owned = volume.identity(temp)
                val buffer = ByteBuffer.allocate(32 * 1024)
                while (true) {
                    val count = try {
                        input.read(buffer.array())
                    } catch (_: IOException) {
                        invalidUpload()
                    }
                    if (count < 0) break
                    if (count == 0) invalidUpload()
                    length += count
                    if (length > maxBytes) {
                        throw PlmException.invalidInput(ViolationCode.FILE_TOO_LARGE, "file", "파일은 ${maxBytes}바이트까지 저장할 수 있습니다.")
                    }
                    digest.update(buffer.array(), 0, count)
                    buffer.clear().limit(count)
                    while (buffer.hasRemaining()) check(out.write(buffer) > 0)
                }
                // 실제 상한 초과가 길이 불일치보다 우선하므로 EOF에서 비교한다.
                if (length != expected) invalidUpload()
                validateMime()
                check(out.size() == length)
                volume.verify()
                check(volume.identity(temp) == owned)
                Files.setPosixFilePermissions(temp, SharedVolume.publishedMode)
                out.force(true)
            }
            recheck()
            val identity = checkNotNull(owned)
            volume.verify()
            check(volume.identity(temp) == identity)
            Files.createLink(target, temp)
            linked = identity
            check(volume.identity(target) == identity)
            volume.sync(volume.objects)
            Files.delete(temp)
            owned = null
            volume.sync(volume.stage)
            volume.verify()
            volume.checkObject(target)
            return PublishedFile(target.fileName.toString(), length, HexFormat.of().formatHex(digest.digest())) {
                volume.discard(target, identity)
            }
        } catch (error: Throwable) {
            linked?.let { volume.discard(target, it) }
            throw error
        } finally {
            owned?.let { volume.discard(temp, it) }
        }
    }

    override fun openVerified(key: String, verify: (PdmVaultStorage.OpenedFile) -> Unit): PdmFileBody {
        requireEnabled()
        val file = try {
            check(KEY.matches(key))
            val path = volume.objects.resolve(key)
            volume.checkObject(path)
            PdmVaultStorage.OpenedFile(FileChannel.open(path, READ, NOFOLLOW_LINKS))
        } catch (_: Exception) {
            throw PlmException.notFound("파일을 찾을 수 없습니다.")
        }
        return file.verified(verify)
    }

    private fun invalidUpload(): Nothing =
        throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "file", "파일을 읽을 수 없습니다.")

    private inline fun <T> storageOperation(operation: () -> T): T = try {
        operation()
    } catch (error: PlmException) {
        throw error
    } catch (_: Exception) {
        throw IllegalStateException("공유 문서 저장소를 사용할 수 없습니다.")
    }

    companion object {
        private val log = LoggerFactory.getLogger(SharedDocumentStorage::class.java)
        val KEY = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.bin")
    }
}
