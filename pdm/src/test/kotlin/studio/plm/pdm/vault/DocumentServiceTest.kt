package studio.plm.pdm.vault

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Import
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pdm.PdmJpaTest
import studio.plm.pdm.PdmTestData
import studio.plm.pdm.TestScope
import studio.plm.pdm.api.DocumentCreate
import studio.plm.pdm.api.DocumentPut
import studio.plm.pdm.api.DocumentView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.shared.PdmScopeService
import studio.plm.pdm.shared.PdmVaultProperties
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat
import kotlin.reflect.full.primaryConstructor

/** 문서 서비스 규칙을 실제 H2와 로컬 임시 저장소로 확인한다. 상대 도메인은 필요 없다. */
@PdmJpaTest
@Import(DocumentService::class, PdmVaultStorage::class, DocumentReleaseTarget::class, DocumentReferenceReader::class, DocumentMembershipGuard::class)
class DocumentServiceTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val service: DocumentService,
    @Autowired private val access: PdmAccess,
    @Autowired private val scopes: PdmScopeService,
    @Autowired private val revisions: RevisionService,
    @Autowired private val documents: PdmDocumentRepository,
    @Autowired private val checkouts: PdmDocumentCheckoutRepository,
    @Autowired private val vault: PdmVaultStorage,
    @Autowired private val vaultProperties: PdmVaultProperties,
    @Autowired private val guard: DocumentMembershipGuard,
    @Autowired private val releaseTarget: DocumentReleaseTarget,
    @Autowired private val referenceReader: DocumentReferenceReader,
) {
    private lateinit var scope: TestScope
    private lateinit var editor2: Actor
    private lateinit var doc: DocumentView

    @BeforeEach
    fun setUp() {
        clearVault()
        scope = data.scope()
        editor2 = data.actor("editor2")
        scope.version = scopes.putMember(scope.id, editor2.userId, PdmRole.EDITOR, scope.manager, scope.version).scopeVersion
        doc = createDocument("DOC-${System.nanoTime().toString().takeLast(8)}", scope.editor)
    }

    @Test
    fun `DOC-03 첫 체크인은 A1에 파일을 붙이고 다음 체크인은 새 반복을 만든다`() {
        assertThat(doc.revision.revisionLabel).isEqualTo("A")
        assertThat(doc.revision.iteration).isEqualTo(1)
        assertThat(doc.file).isNull()
        val firstId = doc.latestRevisionId

        val checkedOut = checkout(scope.editor)
        assertThat(checkedOut.checkout?.userId).isEqualTo(scope.editor.userId)
        assertThat(checkedOut.checkout?.baseRevisionId).isEqualTo(firstId)

        val first = checkin(scope.editor, "spec-a.txt", "first".toByteArray())
        assertThat(first.revision.revisionLabel).isEqualTo("A")
        assertThat(first.revision.iteration).isEqualTo(1)
        assertThat(first.latestRevisionId).isEqualTo(firstId)
        assertThat(first.file?.sha256).isEqualTo(sha256("first".toByteArray()))
        assertThat(first.checkout).isNull()

        checkout(scope.editor)
        val second = checkin(scope.editor, "spec-b.txt", "second".toByteArray())
        assertThat(second.revision.revisionLabel).isEqualTo("A")
        assertThat(second.revision.iteration).isEqualTo(2)
        assertThat(second.revision.sequenceNo).isEqualTo(2)
        assertThat(second.latestRevisionId).isNotEqualTo(firstId)
        assertThat(second.file?.sha256).isEqualTo(sha256("second".toByteArray()))
        assertThat(second.file?.fileName).isEqualTo("spec-b.txt")

        val history = service.revisions(scope.id, doc.id, scope.viewer).items
        assertThat(history).hasSize(2)
        assertThat(history.map { it.revision.iteration }).containsExactly(2, 1)
        assertThat(history.single { it.revision.revisionId == firstId }.file?.sha256).isEqualTo(sha256("first".toByteArray()))
        assertThat(service.get(scope.id, doc.id, firstId, scope.viewer).item.revision.iteration).isEqualTo(1)
    }

    @Test
    fun `DOC-04 과거 버전 내용은 SHA-256과 그대로 일치한다`() {
        val oldBytes = "first-version-content".toByteArray()
        val newBytes = "second-version-content".toByteArray()
        checkout(scope.editor)
        val first = checkin(scope.editor, "old.txt", oldBytes)
        checkout(scope.editor)
        checkin(scope.editor, "new.txt", newBytes)

        assertThat(first.file?.sha256).isEqualTo(sha256(oldBytes))
        assertThat(service.download(scope.id, doc.id, first.latestRevisionId, scope.viewer).readAll()).isEqualTo(oldBytes)
        assertThat(service.download(scope.id, doc.id, first.latestRevisionId, scope.viewer).fileName).isEqualTo("old.txt")
        val latestId = service.get(scope.id, doc.id, null, scope.viewer).item.latestRevisionId
        assertThat(service.download(scope.id, doc.id, latestId, scope.viewer).readAll()).isEqualTo(newBytes)
        assertThatThrownBy { service.download(scope.id, doc.id, "missing", scope.viewer) }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.NOT_FOUND) }
    }

    @Test
    fun `DOC-05 크기 초과와 경로 조작 파일명을 거부하고 storageKey를 노출하지 않는다`() {
        checkout(scope.editor)
        val trapped = assertThatThrownBy {
            service.checkin(scope.id, doc.id, scope.editor, scope.version, MockMultipartFile("file", "../evil.txt", "text/plain", "x".toByteArray()), null)
        }.isInstanceOfSatisfying(PlmException::class.java) { error ->
            assertThat(error.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(error.violations.map { it.code }).contains(ViolationCode.INVALID_FORMAT)
            assertThat(error.message ?: "").doesNotContain(vaultProperties.root)
        }
        assertThat(trapped).isNotNull()
        assertThat(storedFiles()).isEmpty()

        val tooBig = ByteArray(20 * 1024 * 1024 + 1)
        assertThatThrownBy {
            service.checkin(scope.id, doc.id, scope.editor, scope.version, MockMultipartFile("file", "big.bin", "application/octet-stream", tooBig), null)
        }.isInstanceOfSatisfying(PlmException::class.java) { error ->
            assertThat(error.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(error.violations.map { it.code }).contains(ViolationCode.FILE_TOO_LARGE)
        }
        assertThat(storedFiles()).isEmpty()

        val ok = checkin(scope.editor, "ok.txt", "safe".toByteArray())
        assertThat(storedFiles()).hasSize(1)
        assertThat(ok.file).isNotNull()
        assertThat(ok.toString()).doesNotContain(vaultProperties.root)
        assertThat(DocumentView::class.primaryConstructor!!.parameters.map { it.name })
            .doesNotContain("storageKey")
        assertThatThrownBy { vault.open("../ok.txt") }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.NOT_FOUND) }
    }

    @Test
    fun `DOC-06 체크인 트랜잭션이 롤백되면 저장한 파일을 정리한다`() {
        checkout(scope.editor)
        assertThatThrownBy {
            data.inTx {
                service.checkin(
                    scope.id, doc.id, scope.editor, scope.version,
                    MockMultipartFile("file", "rollback.txt", "text/plain", "rollback".toByteArray()), null,
                )
                throw IllegalStateException("강제 롤백")
            }
        }.isInstanceOf(IllegalStateException::class.java)

        assertThat(storedFiles()).isEmpty()
        val after = service.get(scope.id, doc.id, null, scope.editor).item
        assertThat(after.file).isNull()
        assertThat(after.revision.iteration).isEqualTo(1)
        assertThat(after.checkout?.userId).isEqualTo(scope.editor.userId)
        assertThat(access.requireRead(scope.id, scope.editor).version).isEqualTo(scope.version)
    }

    @Test
    fun `DOC-08 초안과 체크아웃이 남은 멤버는 해제하거나 편집 권한 없는 역할로 바꿀 수 없다`() {
        assertThat(guard.blockers(scope.id, scope.editor.userId).map { it.code }).contains(ViolationCode.MEMBER_HAS_DRAFTS)

        checkout(editor2)
        assertThat(guard.blockers(scope.id, editor2.userId).map { it.code }).contains(ViolationCode.MEMBER_HAS_CHECKOUTS)

        assertThatThrownBy { scopes.deleteMember(scope.id, scope.editor.userId, scope.manager, scope.version) }
            .isInstanceOfSatisfying(PlmException::class.java) { error ->
                assertThat(error.code).isEqualTo(ErrorCode.REFERENCE_IN_USE)
                assertThat(error.violations.map { it.code }).contains(ViolationCode.MEMBER_HAS_DRAFTS)
            }
        assertThatThrownBy { scopes.putMember(scope.id, editor2.userId, PdmRole.VIEWER, scope.manager, scope.version) }
            .isInstanceOfSatisfying(PlmException::class.java) { error ->
                assertThat(error.code).isEqualTo(ErrorCode.REFERENCE_IN_USE)
                assertThat(error.violations.map { it.code }).contains(ViolationCode.MEMBER_HAS_CHECKOUTS)
            }
        assertThat(access.requireRead(scope.id, scope.editor).version).isEqualTo(scope.version)
    }

    @Test
    fun `릴리스 대상과 참조 해석은 같은 범위만 다루고 고정 개정을 최신본으로 바꾸지 않는다`() {
        val firstId = doc.latestRevisionId
        val info = data.inTx { releaseTarget.describe(scope.id, setOf(firstId)) }.getValue(firstId)
        assertThat(info.entityType).isEqualTo(PdmRefs.DOCUMENT)
        assertThat(info.number).isEqualTo(doc.number)
        assertThat(info.name).isEqualTo(doc.title)

        data.inTx { releaseTarget.lockAll(scope.id, listOf(doc.id)) }
        val other = data.scope()
        assertCode(ErrorCode.NOT_FOUND) { data.inTx { releaseTarget.lockAll(scope.id, listOf("missing")) } }
        assertCode(ErrorCode.NOT_FOUND) { data.inTx { releaseTarget.lockAll(other.id, listOf(doc.id)) } }

        assertThat(referenceReader.find(doc.id, null)?.revisionId).isEqualTo(firstId)
        checkout(scope.editor)
        val secondId = checkin(scope.editor, "v2.txt", "v2".toByteArray()).latestRevisionId
        assertThat(referenceReader.find(doc.id, null)?.revisionId).isEqualTo(secondId)
        assertThat(referenceReader.find(doc.id, firstId)?.revisionId).isEqualTo(firstId)
        assertThat(referenceReader.find(doc.id, "missing")).isNull()

        val otherDoc = createDocument("DOC2-${System.nanoTime().toString().takeLast(8)}", editor2)
        assertThat(referenceReader.find(otherDoc.id, secondId)).isNull()
    }

    @Test
    fun `문서 정보는 소유자만 고치고 발행 전 초안에서만 바꿀 수 있다`() {
        assertCode(ErrorCode.FORBIDDEN) { service.put(scope.id, doc.id, scope.manager, scope.version, DocumentPut("바꿈")) }
        val updated = service.put(scope.id, doc.id, scope.editor, scope.version, DocumentPut("  새 제목  "))
        scope.version = updated.scopeVersion
        assertThat(updated.result.title).isEqualTo("새 제목")
        assertThat(updated.scopeVersion).isEqualTo(scope.version)

        assertCode(ErrorCode.INVALID_TRANSITION) { service.cancelCheckout(scope.id, doc.id, scope.editor, scope.version) }
        checkout(scope.editor)
        assertCode(ErrorCode.FORBIDDEN) { service.cancelCheckout(scope.id, doc.id, editor2, scope.version) }
        val cancelled = service.cancelCheckout(scope.id, doc.id, scope.editor, scope.version)
        scope.version = cancelled.scopeVersion
        assertThat(cancelled.result.checkout).isNull()
        assertCode(ErrorCode.DUPLICATE) { service.create(scope.id, scope.editor, scope.version, DocumentCreate(doc.number, "중복")) }
    }

    private fun createDocument(number: String, actor: Actor): DocumentView {
        val reply = service.create(scope.id, actor, scope.version, DocumentCreate(number, "사양서"))
        scope.version = reply.scopeVersion
        return reply.result
    }

    private fun checkout(actor: Actor): DocumentView {
        val reply = service.checkout(scope.id, doc.id, actor, scope.version)
        scope.version = reply.scopeVersion
        return reply.result
    }

    private fun checkin(actor: Actor, name: String, bytes: ByteArray): DocumentView {
        val reply = service.checkin(scope.id, doc.id, actor, scope.version, MockMultipartFile("file", name, "text/plain", bytes), null)
        scope.version = reply.scopeVersion
        return reply.result
    }

    private fun storedFiles(): List<Path> {
        val root = Path.of(vaultProperties.root)
        if (!Files.isDirectory(root)) return emptyList()
        return Files.list(root).use { stream -> stream.filter { Files.isRegularFile(it) }.toList() }
    }

    private fun clearVault() {
        val root = Path.of(vaultProperties.root)
        if (!Files.isDirectory(root)) return
        Files.list(root).use { stream -> stream.forEach { Files.deleteIfExists(it) } }
    }

    private fun DocumentContent.readAll(): ByteArray = open().stream.use { it.readAllBytes() }

    private fun sha256(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }

    private companion object {
        private val vaultRoot: Path = Files.createTempDirectory("pdm-vault-unit-")

        @JvmStatic
        @DynamicPropertySource
        fun vaultProperties(registry: DynamicPropertyRegistry) {
            registry.add("plm.pdm.vault.enabled") { "true" }
            registry.add("plm.pdm.vault.root") { vaultRoot.toAbsolutePath().toString() }
        }
    }
}
