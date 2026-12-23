package studio.plm.pdm.part

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Import
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.FileMetaInput
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.PdmJpaTest
import studio.plm.pdm.PdmTestData
import studio.plm.pdm.api.PartAttachmentLink
import studio.plm.pdm.api.PartCreate
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.vault.DocumentPdfSource
import studio.plm.pdm.vault.PdmDocument
import studio.plm.pdm.vault.PdmDocumentRepository
import studio.plm.pdm.vault.PdmVaultStorage
import java.nio.file.Files
import java.nio.file.Path

/** 저장소를 끈 구성에서 이미 있는 첨부는 조회·해제만 된다. 연결과 본문은 404다. */
@PdmJpaTest
@Import(PartService::class, PartAttachmentService::class, DocumentPdfSource::class, PdmVaultStorage::class)
class PartAttachmentVaultDisabledTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val parts: PartService,
    @Autowired private val service: PartAttachmentService,
    @Autowired private val attachments: PdmPartAttachmentRepository,
    @Autowired private val documents: PdmDocumentRepository,
    @Autowired private val revisions: RevisionService,
) {
    @Test
    fun `PDF-09 저장소가 꺼져 있으면 연결과 본문은 404이고 목록과 해제는 된다`() {
        val scope = data.scope()
        val created = parts.create(scope.id, scope.editor, scope.version, PartCreate("P-OFF", "저장소 꺼짐", null, "EA"))
        scope.version = created.scopeVersion
        val partId = created.result.id
        val partRevisionId = created.result.latestRevisionId
        val (documentId, documentRevisionId, fileId) = data.inTx {
            val doc = documents.saveAndFlush(PdmDocument(scope.id, "DOC-OFF", "저장소 꺼짐", scope.editor.userId))
            val revision = revisions.create(
                CreateRevisionCommand(
                    PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), PdmRefs.scope(scope.id), null,
                    FileMetaInput("stored.pdf", 5, SHA, "application/pdf", "server-key"), scope.editor,
                ),
            )
            Triple(doc.id, revision.id, revision.file!!.id)
        }
        // 저장소가 켜져 있을 때 만든 연결을 흉내 낸다.
        val row = data.inTx {
            attachments.saveAndFlush(PdmPartAttachment(partRevisionId, documentId, documentRevisionId, fileId, SHA, scope.editor.userId))
        }

        assertCode(ErrorCode.NOT_FOUND) {
            service.link(scope.id, partId, partRevisionId, scope.editor, scope.version, PartAttachmentLink(documentId, documentRevisionId))
        }
        assertCode(ErrorCode.NOT_FOUND) { service.content(scope.id, partId, partRevisionId, row.id, scope.viewer) }
        val listed = service.list(scope.id, partId, partRevisionId, scope.viewer)
        assertThat(listed.scopeVersion).isEqualTo(scope.version)
        assertThat(listed.items.single().file.sha256).isEqualTo(SHA)

        val removed = service.unlink(scope.id, partId, partRevisionId, row.id, scope.editor, scope.version)
        assertThat(removed.scopeVersion).isEqualTo(scope.version + 1)
        assertThat(service.list(scope.id, partId, partRevisionId, scope.viewer).items).isEmpty()
        assertThat(data.inTx { revisions.findAll(listOf(documentRevisionId)) }).containsKey(documentRevisionId)
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }

    private companion object {
        val SHA = "a".repeat(64)
        private val vaultRoot: Path = Files.createTempDirectory("pdm-attachment-disabled-")

        @JvmStatic
        @DynamicPropertySource
        fun vaultProperties(registry: DynamicPropertyRegistry) {
            registry.add("plm.pdm.vault.enabled") { "false" }
            registry.add("plm.pdm.vault.root") { vaultRoot.toAbsolutePath().toString() }
        }
    }
}
