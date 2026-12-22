package studio.plm.pdm.vault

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
import studio.plm.pdm.api.DocumentCreate
import studio.plm.pdm.api.PdmRefs
import java.nio.file.Files
import java.nio.file.Path

/** 저장소가 꺼진 구성에서는 문서 쓰기와 다운로드가 404다. */
@PdmJpaTest
@Import(DocumentService::class, PdmVaultStorage::class, DocumentReleaseTarget::class, DocumentReferenceReader::class, DocumentMembershipGuard::class)
class DocumentVaultDisabledTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val service: DocumentService,
    @Autowired private val documents: PdmDocumentRepository,
    @Autowired private val revisions: RevisionService,
) {
    @Test
    fun `DOC-07 저장소가 꺼져 있으면 문서 쓰기와 다운로드는 404다`() {
        val scope = data.scope()
        assertCode(ErrorCode.NOT_FOUND) {
            service.create(scope.id, scope.editor, scope.version, DocumentCreate("DOC-OFF", "저장소 꺼짐"))
        }
        val doc = data.inTx {
            val saved = documents.saveAndFlush(PdmDocument(scope.id, "DOC-OFF", "저장소 꺼짐", scope.editor.userId))
            revisions.create(
                CreateRevisionCommand(
                    PdmRefs.ref(PdmRefs.DOCUMENT, saved.id), PdmRefs.scope(scope.id), null,
                    FileMetaInput("stored.txt", 5, "a".repeat(64), "text/plain", "server-key"), scope.editor,
                ),
            )
            saved
        }
        val revisionId = data.inTx { revisions.findLatest(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id))!!.id }
        assertCode(ErrorCode.NOT_FOUND) { service.checkout(scope.id, doc.id, scope.editor, scope.version) }
        assertCode(ErrorCode.NOT_FOUND) { service.download(scope.id, doc.id, revisionId, scope.viewer) }
        assertThat(data.inTx { revisions.findLatest(PdmRefs.ref(PdmRefs.DOCUMENT, doc.id))!!.lifecycleState.name }).isEqualTo("IN_WORK")
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }

    private companion object {
        private val vaultRoot: Path = Files.createTempDirectory("pdm-vault-disabled-")

        @JvmStatic
        @DynamicPropertySource
        fun vaultProperties(registry: DynamicPropertyRegistry) {
            registry.add("plm.pdm.vault.enabled") { "false" }
            registry.add("plm.pdm.vault.root") { vaultRoot.toAbsolutePath().toString() }
        }
    }
}
