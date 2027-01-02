package studio.plm.pdm.vault

import org.springframework.web.multipart.MultipartFile
import studio.plm.pdm.api.PdmFileBody

/** 파일을 게시한 뒤 그 요청의 원본만 되돌릴 수 있는 작업을 반환한다. */
class PublishedFile(val key: String, val size: Long, val sha256: String, val rollback: () -> Unit)

interface DocumentStorage {
    val maxBytes: Long
    fun requireEnabled()
    fun requireWritable() = requireEnabled()

    /** [documentIds]는 이번 쓰기가 다루는 문서 전부다. 좁은 확인을 켜지 않은 저장소는 전체를 확인한다. */
    fun requireWritable(documentIds: Collection<String>) = requireWritable()
    fun publish(file: MultipartFile, validateMime: () -> Unit): PublishedFile

    /** 게시 직전의 재확인도 [requireWritable]과 같은 문서로 한정한다. */
    fun publish(file: MultipartFile, documentIds: Collection<String>, validateMime: () -> Unit): PublishedFile = publish(file, validateMime)
    fun openVerified(key: String, verify: (PdmVaultStorage.OpenedFile) -> Unit): PdmFileBody
}
