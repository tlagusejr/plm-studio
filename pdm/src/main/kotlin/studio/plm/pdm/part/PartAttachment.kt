package studio.plm.pdm.part

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Table
import org.springframework.data.jpa.repository.JpaRepository
import studio.plm.core.persistence.VersionedEntity

/** 품목 개정과 Vault 문서 고정 개정의 연결. 만든 뒤 바꾸지 않고 해제할 때 지운다. 문서와 파일은 건드리지 않는다. */
@Entity
@Table(name = "pdm_part_attachment")
class PdmPartAttachment(
    @Column(name = "part_revision_id", nullable = false, length = 36, updatable = false)
    val partRevisionId: String,
    @Column(name = "document_id", nullable = false, length = 36, updatable = false)
    val documentId: String,
    @Column(name = "document_revision_id", nullable = false, length = 36, updatable = false)
    val documentRevisionId: String,
    @Column(name = "file_id", nullable = false, length = 36, updatable = false)
    val fileId: String,
    @Column(name = "sha256", nullable = false, length = 64, updatable = false)
    val sha256: String,
    @Column(name = "linked_by", nullable = false, length = 36, updatable = false)
    val linkedBy: String,
) : VersionedEntity() {
    /** 새 품목 개정으로 복사한다. 고정한 문서 개정·파일·해시는 그대로다. */
    fun copyTo(partRevisionId: String, linkedBy: String) =
        PdmPartAttachment(partRevisionId, documentId, documentRevisionId, fileId, sha256, linkedBy)
}

interface PdmPartAttachmentRepository : JpaRepository<PdmPartAttachment, String> {
    fun findAllByPartRevisionId(partRevisionId: String): List<PdmPartAttachment>

    fun findByIdAndPartRevisionId(id: String, partRevisionId: String): PdmPartAttachment?

    fun existsByPartRevisionIdAndDocumentId(partRevisionId: String, documentId: String): Boolean
}
