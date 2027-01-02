package studio.plm.pdm.vault

import org.slf4j.LoggerFactory
import org.springframework.boot.ApplicationArguments
import org.springframework.boot.ApplicationRunner
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.core.env.Environment
import org.springframework.data.domain.Limit
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.shared.SharedVolumeSettings
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.READ
import java.time.Clock
import java.time.Duration

data class VolumeReference(val id: String, val key: String?, val size: Long)

fun interface VolumeReferences {
    fun visit(check: (VolumeReference) -> Unit)

    /** 지정한 문서의 이력 파일만 확인한다. 한정할 수 없는 구현은 전체를 확인한다. */
    fun visit(documentIds: Collection<String>, check: (VolumeReference) -> Unit) = visit(check)
}

/** 이력이나 본문을 적재하지 않고 불변 메타데이터만 키 순서로 나눠 읽는다. */
@Component
@ConditionalOnProperty(prefix = SharedVolumeSettings.PREFIX, name = ["provider"], havingValue = "shared")
class DocumentVolumeReferences(private val documents: PdmDocumentRepository) : VolumeReferences {
    @Transactional(readOnly = true)
    override fun visit(check: (VolumeReference) -> Unit) {
        var after = ""
        do {
            val batch = documents.volumeReferences(after, Limit.of(256))
            batch.forEach(check)
            if (batch.size < 256) return
            after = batch.last().id
        } while (true)
    }

    @Transactional(readOnly = true)
    override fun visit(documentIds: Collection<String>, check: (VolumeReference) -> Unit) {
        if (documentIds.isNotEmpty()) documents.volumeReferencesOf(documentIds.toSortedSet()).forEach(check)
    }
}

/** 명시적으로 요청한 기동에서만 대조한다. 파일·키를 출력하거나 변경하지 않는다. */
@Component
@ConditionalOnProperty(prefix = SharedVolumeSettings.PREFIX, name = ["provider"], havingValue = "shared")
class VolumeInventory(
    private val settings: SharedVolumeSettings,
    private val documents: PdmDocumentRepository,
    private val revisions: RevisionService,
    private val clock: Clock,
    private val env: Environment,
) : ApplicationRunner {
    data class Counts(val missing: Int, val unreferenced: Int, val unfinished: Int)

    enum class DamageReason { KEY_INVALID, MISSING, ATTRIBUTES_CHANGED, SIZE_CHANGED, UNREADABLE }

    /** 복구할 개정 한 건. 파일 이름·저장 키·경로는 담지 않는다. */
    data class Damage(val scopeId: String, val documentId: String, val revisionId: String, val reason: DamageReason)

    override fun run(args: ApplicationArguments) {
        if (env.getProperty("plm.pdm.volume.inspect", Boolean::class.java, false)) {
            val log = LoggerFactory.getLogger(javaClass)
            log.info("공유 문서 저장소 대조 결과 {}", inspect())
            val damaged = damaged()
            damaged.take(MAX_REPORTED).forEach {
                log.warn(
                    "공유 문서 저장소 복구 대상 reason={} scopeId={} documentId={} revisionId={}",
                    it.reason, it.scopeId, it.documentId, it.revisionId,
                )
            }
            if (damaged.isNotEmpty()) log.warn("공유 문서 저장소 복구 대상 합계 {} (표시 {})", damaged.size, minOf(damaged.size, MAX_REPORTED))
        }
    }

    @Transactional(readOnly = true)
    fun inspect(): Counts {
        val referenced = mutableSetOf<String>()
        documents.findAll().forEach { doc ->
            revisions.history(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id)).forEach { revision ->
                revision.file?.storageKey?.let { referenced.add(it) }
            }
        }
        val cutoff = clock.instant().minus(Duration.ofHours(24))
        fun old(file: Path) = Files.getLastModifiedTime(file, NOFOLLOW_LINKS).toInstant().isBefore(cutoff)
        try {
            val volume = SharedVolume(settings)
            var candidates = 0
            var unfinished = 0
            Files.newDirectoryStream(volume.objects).use { files ->
                for (file in files) {
                    if (!Files.isRegularFile(file, NOFOLLOW_LINKS)) continue
                    val name = file.fileName.toString()
                    if (SharedDocumentStorage.KEY.matches(name)) {
                        if (!referenced.remove(name) && old(file)) candidates++
                    } else if (name.endsWith(".probe") && old(file)) unfinished++
                }
            }
            Files.newDirectoryStream(volume.stage).use { files ->
                for (file in files) if (Files.isRegularFile(file, NOFOLLOW_LINKS) && old(file)) unfinished++
            }
            volume.verify()
            return Counts(referenced.size, candidates, unfinished)
        } catch (_: Exception) {
            throw IllegalStateException("공유 문서 저장소 대조를 완료하지 못했습니다.")
        }
    }

    /** 쓰기 확인과 같은 조건으로 모든 이력 파일을 대조한다. 본문 해시는 내려받을 때 확인하므로 읽지 않는다. */
    @Transactional(readOnly = true)
    fun damaged(): List<Damage> = try {
        val volume = SharedVolume(settings)
        val found = documents.findAll().sortedBy { it.id }.flatMap { doc ->
            revisions.history(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id)).mapNotNull { revision ->
                revision.file?.let { file -> reason(volume, file.storageKey, file.sizeBytes) }?.let { Damage(doc.scopeId, doc.id, revision.id, it) }
            }
        }
        volume.verify()
        found
    } catch (_: Exception) {
        throw IllegalStateException("공유 문서 저장소 대조를 완료하지 못했습니다.")
    }

    private fun reason(volume: SharedVolume, key: String?, size: Long): DamageReason? {
        if (key == null || !SharedDocumentStorage.KEY.matches(key)) return DamageReason.KEY_INVALID
        val path = volume.objects.resolve(key)
        if (Files.notExists(path, NOFOLLOW_LINKS)) return DamageReason.MISSING
        try {
            volume.checkObject(path)
        } catch (_: Exception) {
            return DamageReason.ATTRIBUTES_CHANGED
        }
        return try {
            if (FileChannel.open(path, READ, NOFOLLOW_LINKS).use { it.size() } == size) null else DamageReason.SIZE_CHANGED
        } catch (_: Exception) {
            DamageReason.UNREADABLE
        }
    }

    private companion object {
        const val MAX_REPORTED = 200
    }
}
