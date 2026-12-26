package studio.plm.pdm.vault

import org.springframework.web.multipart.MultipartFile
import studio.plm.pdm.api.PdmFileBody

/** 파일을 게시한 뒤 그 요청의 원본만 되돌릴 수 있는 작업을 반환한다. */
class PublishedFile(val key: String, val size: Long, val sha256: String, val rollback: () -> Unit)

interface DocumentStorage {
    val maxBytes: Long
    fun requireEnabled()
    fun requireWritable() = requireEnabled()
    fun publish(file: MultipartFile, validateMime: () -> Unit): PublishedFile
    fun openVerified(key: String, verify: (PdmVaultStorage.OpenedFile) -> Unit): PdmFileBody
}
