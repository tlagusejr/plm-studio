package studio.plm.it.pdm.vault

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.mock.web.MockMultipartFile
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.shared.PdmVaultProperties
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID

/** 실제 빈과 H2 마이그레이션으로 문서 Vault HTTP 계약을 확인한다. 상대 도메인은 쓰지 않는다. */
@PdmIntegrationTest
class DocumentHttpTest : PdmFixture() {
    @Autowired
    lateinit var vaultProperties: PdmVaultProperties

    @Autowired
    lateinit var revisions: RevisionService

    @Autowired
    lateinit var transactions: PlatformTransactionManager

    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `DOC-01 체크아웃 경합은 한 건만 성공하고 뒤의 체크아웃은 충돌한다`() {
        val doc = createDocument()
        val documentId = doc["id"].asText()
        val expected = scope.version
        val responses = race(
            { call("POST", "${scope.path}/documents/$documentId/checkout", scope.editor, expected) },
            { call("POST", "${scope.path}/documents/$documentId/checkout", scope.editor2, expected) },
        )
        assertThat(responses.map { it.status }).containsExactlyInAnyOrder(200, 409)
        val rejected = responses.single { it.status == 409 }
        assertThat(rejected.json["code"].asText()).isIn("STALE_VERSION", "CHECKOUT_CONFLICT")
        val winner = responses.single { it.status == 200 }
        assertThat(winner.json["scopeVersion"].asLong()).isEqualTo(expected + 1)
        assertThat(winner.json["result"]["checkout"]["userId"].asText()).isIn(uid(scope.editor), uid(scope.editor2))

        scope.version = get(scope)["scopeVersion"].asLong()
        assertThat(scope.version).isEqualTo(expected + 1)
        call("POST", "${scope.path}/documents/$documentId/checkout", scope.editor, scope.version).expect(409, "CHECKOUT_CONFLICT")
        assertThat(get(scope, "/documents/$documentId")["item"]["checkout"]["userId"].asText())
            .isIn(uid(scope.editor), uid(scope.editor2))
    }

    @Test
    fun `DOC-02 체크아웃 취소와 체크인은 체크아웃 본인만 한다`() {
        val documentId = createDocument()["id"].asText()
        call("POST", "${scope.path}/documents/$documentId/checkout", scope.viewer, scope.version).expect(403, "FORBIDDEN")
        val checkedOut = write(scope, "POST", "/documents/$documentId/checkout", null)
        assertThat(checkedOut["checkout"]["userId"].asText()).isEqualTo(uid(scope.editor))
        call("POST", "${scope.path}/documents/$documentId/checkout", scope.editor, scope.version).expect(409, "CHECKOUT_CONFLICT")

        call("POST", "${scope.path}/documents/$documentId/cancel-checkout", scope.editor2, scope.version).expect(403, "FORBIDDEN")
        checkin(scope, documentId, scope.editor2, "other.txt", "x".toByteArray()).expect(403, "FORBIDDEN")
        call("POST", "${scope.path}/documents/$documentId/cancel-checkout", scope.manager, scope.version).expect(403, "FORBIDDEN")
        assertThat(get(scope, "/documents/$documentId")["item"]["checkout"]["userId"].asText()).isEqualTo(uid(scope.editor))

        val cancelled = write(scope, "POST", "/documents/$documentId/cancel-checkout", null)
        assertThat(cancelled["checkout"].isNull).isTrue()
        call("POST", "${scope.path}/documents/$documentId/cancel-checkout", scope.editor, scope.version).expect(409, "INVALID_TRANSITION")

        write(scope, "POST", "/documents/$documentId/checkout", null)
        val uploaded = checkin(scope, documentId, scope.editor, "mine.txt", "hello".toByteArray()).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
        assertThat(uploaded["result"]["checkout"].isNull).isTrue()
        assertThat(uploaded["result"]["file"]["fileName"].asText()).isEqualTo("mine.txt")
    }

    @Test
    fun `DOC-03 HTTP 체크인은 A1에 파일을 붙이고 다음은 A2 반복을 만든다`() {
        val doc = createDocument()
        val documentId = doc["id"].asText()
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val first = checkin(scope, documentId, scope.editor, "one.txt", "first".toByteArray(), note = "첫 파일").expect(200)
        scope.version = first["scopeVersion"].asLong()
        assertThat(first["result"]["revision"]["revisionLabel"].asText()).isEqualTo("A")
        assertThat(first["result"]["revision"]["iteration"].asInt()).isEqualTo(1)
        assertThat(first["result"]["latestRevisionId"].asText()).isEqualTo(doc["latestRevisionId"].asText())
        assertThat(first["result"]["file"]["sha256"].asText()).isEqualTo(sha256("first".toByteArray()))

        write(scope, "POST", "/documents/$documentId/checkout", null)
        val second = checkin(scope, documentId, scope.editor, "two.txt", "second".toByteArray()).expect(200)
        scope.version = second["scopeVersion"].asLong()
        assertThat(second["result"]["revision"]["revisionLabel"].asText()).isEqualTo("A")
        assertThat(second["result"]["revision"]["iteration"].asInt()).isEqualTo(2)
        assertThat(second["result"]["revision"]["sequenceNo"].asInt()).isEqualTo(2)
        assertThat(second["result"]["latestRevisionId"].asText()).isNotEqualTo(doc["latestRevisionId"].asText())

        val history = get(scope, "/documents/$documentId/revisions", scope.viewer)
        assertThat(history["items"]).hasSize(2)
        assertThat(history["items"].map { it["revision"]["iteration"].asInt() }).containsExactly(2, 1)
        assertThat(history["items"].first()["file"]["fileName"].asText()).isEqualTo("two.txt")
    }

    @Test
    fun `첫 체크인의 메모는 메모가 없는 개정에 남고 다음 체크인이 바꾸지 않는다`() {
        val documentId = createDocument()["id"].asText()
        assertThat(checkinWithNote(documentId, " 고객 승인본 ")).isEqualTo("고객 승인본")
        assertThat(checkinWithNote(documentId, "치수 수정")).isEqualTo("치수 수정")
        assertThat(notes(documentId)).containsExactly("치수 수정", "고객 승인본")

        assertThat(checkinWithNote(newRevision(note = null), "개정 뒤 첫 파일")).isEqualTo("개정 뒤 첫 파일")
    }

    @Test
    fun `메모 없이 체크인하면 개정에 있던 메모를 그대로 둔다`() {
        listOf(null, "  ").forEach { note ->
            val documentId = newRevision(note = "규격 변경")
            assertThat(checkinWithNote(documentId, note)).isEqualTo("규격 변경")
            assertThat(notes(documentId)).containsExactly("규격 변경", null)
        }
    }

    @Test
    fun `개정과 첫 체크인에 모두 메모가 있으면 개정 메모 뒤에 줄을 바꿔 함께 남긴다`() {
        val documentId = newRevision(note = "규격 변경")
        assertThat(checkinWithNote(documentId, "고객 승인본")).isEqualTo("규격 변경\n고객 승인본")
        assertThat(notes(documentId)).containsExactly("규격 변경\n고객 승인본", null)
    }

    @Test
    fun `개정과 첫 체크인의 메모가 같으면 한 번만 남긴다`() {
        assertThat(checkinWithNote(newRevision(note = "규격 변경"), " 규격 변경 ")).isEqualTo("규격 변경")
        // 브라우저는 multipart로 보내는 글의 줄바꿈을 CRLF로 바꾼다.
        assertThat(checkinWithNote(newRevision(note = "규격 변경\n도면 3장"), "규격 변경\r\n도면 3장")).isEqualTo("규격 변경\n도면 3장")
    }

    @Test
    fun `합친 메모가 1000자를 넘으면 아무것도 저장하지 않고 체크인을 거절한다`() {
        val existing = "가".repeat(600)
        val documentId = newRevision(note = existing)
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val files = storedFileCount()
        fun state() = listOf(get(scope, "/documents/$documentId"), get(scope, "/documents/$documentId/revisions"), get(scope, "/audit"))
        val before = state()

        val refused = checkin(scope, documentId, scope.editor, "long.txt", "x".toByteArray(), note = "나".repeat(400)).expect(400, "INVALID_INPUT")
        val violation = refused["violations"].single()
        assertThat(violation["code"].asText()).isEqualTo("OUT_OF_RANGE")
        assertThat(violation["field"].asText()).isEqualTo("note")
        assertThat(violation["message"].asText()).contains("1000자", "이미 있는 메모 600자")
        assertThat(state()).isEqualTo(before)
        assertThat(before.first()["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(before.first()["item"]["file"].isNull).isTrue()
        assertThat(before.first()["item"]["revision"]["note"].asText()).isEqualTo(existing)
        assertThat(storedFileCount()).isEqualTo(files)

        val accepted = checkin(scope, documentId, scope.editor, "long.txt", "x".toByteArray(), note = "나".repeat(399)).expect(200)
        assertThat(accepted["result"]["revision"]["note"].asText()).hasSize(1000).startsWith(existing + "\n나")
    }

    @Test
    fun `DOC-04 과거 버전 다운로드와 이력은 저장본을 그대로 돌려준다`() {
        val firstBytes = "first-version".toByteArray()
        val secondBytes = "second-version".toByteArray()
        val documentId = createDocument()["id"].asText()
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val first = checkin(scope, documentId, scope.editor, "old.txt", firstBytes).expect(200)
        scope.version = first["scopeVersion"].asLong()
        val firstRevision = first["result"]["latestRevisionId"].asText()
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val second = checkin(scope, documentId, scope.editor, "new.txt", secondBytes).expect(200)
        scope.version = second["scopeVersion"].asLong()
        val secondRevision = second["result"]["latestRevisionId"].asText()

        val oldContent = call("GET", "${scope.path}/documents/$documentId/revisions/$firstRevision/content", scope.viewer)
        oldContent.expect(200)
        assertThat(oldContent.raw.contentAsByteArray).isEqualTo(firstBytes)
        assertThat(oldContent.raw.getHeader("Content-Disposition")).contains("attachment").contains("old.txt")
        val newContent = call("GET", "${scope.path}/documents/$documentId/revisions/$secondRevision/content", scope.viewer)
        newContent.expect(200)
        assertThat(newContent.raw.contentAsByteArray).isEqualTo(secondBytes)
        assertThat(sha256(firstBytes)).isEqualTo(first["result"]["file"]["sha256"].asText())
        assertThat(sha256(secondBytes)).isEqualTo(second["result"]["file"]["sha256"].asText())

        val pinned = call("GET", "${scope.path}/documents/$documentId?revisionId=$firstRevision", scope.viewer).expect(200)
        assertThat(pinned["item"]["revision"]["revisionId"].asText()).isEqualTo(firstRevision)
        assertThat(pinned["item"]["file"]["sha256"].asText()).isEqualTo(sha256(firstBytes))
        assertThat(pinned["item"]["latestRevisionId"].asText()).isEqualTo(secondRevision)
        call("GET", "${scope.path}/documents/$documentId?revisionId=missing", scope.viewer).expect(404, "NOT_FOUND")
    }

    @Test
    fun `DOC-05 크기 초과와 경로 조작 파일은 400이고 storageKey와 경로를 노출하지 않는다`() {
        val documentId = createDocument()["id"].asText()
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val before = storedFileCount()
        val beforeNames = storedFiles().map { it.fileName.toString() }.toSet()

        val traversal = checkin(scope, documentId, scope.editor, "../evil.txt", "evil".toByteArray()).expect(400, "INVALID_INPUT")
        assertThat(traversal["violations"].map { it["code"].asText() }).contains("INVALID_FORMAT")
        val backslash = checkin(scope, documentId, scope.editor, "dir\\evil.txt", "evil".toByteArray()).expect(400, "INVALID_INPUT")
        assertThat(backslash["violations"].map { it["code"].asText() }).contains("INVALID_FORMAT")
        assertThat(storedFileCount()).isEqualTo(before)
        assertThat(get(scope, "/documents/$documentId")["item"]["file"].isNull).isTrue()

        val big = ByteArray(20 * 1024 * 1024 + 1)
        val tooLarge = checkin(scope, documentId, scope.editor, "big.bin", big).expect(400, "INVALID_INPUT")
        assertThat(tooLarge["violations"].map { it["code"].asText() }).contains("FILE_TOO_LARGE")
        assertThat(storedFileCount()).isEqualTo(before)
        assertThat(get(scope, "/documents/$documentId")["item"]["file"].isNull).isTrue()

        val ok = checkin(scope, documentId, scope.editor, "ok.txt", "ok-content".toByteArray()).expect(200)
        scope.version = ok["scopeVersion"].asLong()
        val storedKey = storedFiles().map { it.fileName.toString() }.filterNot { it in beforeNames }.single()
        val json = ok.toString()
        assertThat(json).doesNotContain("storageKey")
        assertThat(json).doesNotContain(vaultProperties.root)
        assertThat(json).doesNotContain(storedKey)
        val revisionId = ok["result"]["latestRevisionId"].asText()
        val content = call("GET", "${scope.path}/documents/$documentId/revisions/$revisionId/content", scope.viewer)
        content.expect(200)
        assertThat(content.raw.getHeader("Content-Disposition")).doesNotContain(storedKey).doesNotContain(vaultProperties.root)
        assertThat(content.json.toString()).doesNotContain("storageKey")
    }

    @Test
    fun `DOC-06 실패한 체크인은 저장 파일을 남기지 않는다`() {
        val documentId = createDocument()["id"].asText()
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val before = storedFileCount()
        val version = scope.version
        checkin(scope, documentId, scope.editor, "too-big.bin", ByteArray(20 * 1024 * 1024 + 1)).expect(400)
        checkin(scope, documentId, scope.editor, "bad\nname.txt", "x".toByteArray()).expect(400)
        val stale = upload(
            scope.path + "/documents/$documentId/checkin", scope.editor, version - 1,
            MockMultipartFile("file", "stale.txt", "text/plain", "x".toByteArray()),
        )
        stale.expect(409, "STALE_VERSION")
        upload(
            scope.path + "/documents/$documentId/checkin", scope.viewer, version,
            MockMultipartFile("file", "viewer.txt", "text/plain", "x".toByteArray()),
        ).expect(403, "FORBIDDEN")
        assertThat(storedFileCount()).isEqualTo(before)
        assertThat(get(scope, "/documents/$documentId")["item"]["file"].isNull).isTrue()
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)
        assertThat(get(scope, "/documents/$documentId")["item"]["checkout"]["userId"].asText()).isEqualTo(uid(scope.editor))
    }

    @Test
    fun `DOC-07 권한 없는 범위 다운로드와 없는 파일은 거절한다`() {
        val documentId = createDocument()["id"].asText()
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val uploaded = checkin(scope, documentId, scope.editor, "secret.txt", "secret".toByteArray()).expect(200)
        scope.version = uploaded["scopeVersion"].asLong()
        val revisionId = uploaded["result"]["latestRevisionId"].asText()

        call("GET", "${scope.path}/documents/$documentId/revisions/$revisionId/content", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "${scope.path}/documents/$documentId/revisions/$revisionId/content", null).expect(401, "UNAUTHENTICATED")
        call("GET", "/pdm/scopes/none/documents/$documentId/revisions/$revisionId/content", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/documents/$documentId/revisions/missing/content", scope.viewer).expect(404, "NOT_FOUND")
        val otherScope = newScope()
        val otherDocId = createDocument(otherScope)["id"].asText()
        call("GET", "${otherScope.path}/documents/$otherDocId/revisions/$revisionId/content", otherScope.viewer).expect(404, "NOT_FOUND")
        val filelessDocId = createDocument()["id"].asText()
        val filelessRevision = get(scope, "/documents/$filelessDocId")["item"]["latestRevisionId"].asText()
        call("GET", "${scope.path}/documents/$filelessDocId/revisions/$filelessRevision/content", scope.viewer).expect(404, "NOT_FOUND")
        val allowed = call("GET", "${scope.path}/documents/$documentId/revisions/$revisionId/content", scope.viewer)
        allowed.expect(200)
        assertThat(allowed.raw.contentAsByteArray).isEqualTo("secret".toByteArray())
    }

    @Test
    fun `DOC-08 남은 초안과 체크아웃은 멤버 해제와 역할 축소를 막는다`() {
        val documentId = createDocument()["id"].asText()
        val blockedDraft = call("DELETE", "${scope.path}/members/${uid(scope.editor)}", scope.manager, scope.version).expect(409, "REFERENCE_IN_USE")
        assertThat(blockedDraft["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_DRAFTS")
        val roleBlocked = call("PUT", "${scope.path}/members/${uid(scope.editor)}", scope.manager, scope.version, mapOf("role" to "VIEWER")).expect(409, "REFERENCE_IN_USE")
        assertThat(roleBlocked["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_DRAFTS")

        write(scope, "POST", "/documents/$documentId/checkout", null, scope.editor2)
        val blockedCheckout = call("DELETE", "${scope.path}/members/${uid(scope.editor2)}", scope.manager, scope.version).expect(409, "REFERENCE_IN_USE")
        assertThat(blockedCheckout["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_CHECKOUTS")
        val checkoutRole = call("PUT", "${scope.path}/members/${uid(scope.editor2)}", scope.manager, scope.version, mapOf("role" to "VIEWER")).expect(409, "REFERENCE_IN_USE")
        assertThat(checkoutRole["violations"].map { it["code"].asText() }).contains("MEMBER_HAS_CHECKOUTS")

        // 해제할 수 없는 실패는 버전을 올리지 않는다.
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/members")["items"].map { it["userId"].asText() }).contains(uid(scope.editor), uid(scope.editor2))
    }

    @Test
    fun `문서 오류는 401 400 403 404 405 409로 매핑된다`() {
        val body = mapOf("number" to "DOC-ERR", "title" to "제목")
        call("POST", "${scope.path}/documents", null, scope.version, body).expect(401, "UNAUTHENTICATED")
        call("POST", "${scope.path}/documents", scope.viewer, scope.version, body).expect(403, "FORBIDDEN")
        call("POST", "${scope.path}/documents", scope.editor, scope.version - 1, body).expect(409, "STALE_VERSION")
        call("POST", "${scope.path}/documents", scope.editor, scope.version, mapOf("number" to "!!", "title" to "제목")).expect(400, "INVALID_INPUT")
        call("POST", "${scope.path}/documents", scope.editor, scope.version, mapOf("number" to "DOC-ERR")).expect(400, "INVALID_INPUT")
        call("PATCH", "${scope.path}/documents", scope.editor).expect(405, "METHOD_NOT_ALLOWED")
        call("POST", "/pdm/scopes/none/documents", scope.editor, 0, body).expect(404, "NOT_FOUND")

        val doc = call("POST", "${scope.path}/documents", scope.editor, scope.version, body).expect(201)
        scope.version = doc["scopeVersion"].asLong()
        call("POST", "${scope.path}/documents", scope.editor, scope.version, mapOf("number" to " doc-err ", "title" to "중복")).expect(409, "DUPLICATE")
        val newScope = newScope()
        val sameNumber = call("POST", "${newScope.path}/documents", newScope.editor, newScope.version, body).expect(201)
        assertThat(sameNumber["result"]["number"].asText()).isEqualTo("DOC-ERR")
        call("GET", "${scope.path}/documents/${doc["result"]["id"].asText()}", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "${scope.path}/documents/missing", scope.viewer).expect(404, "NOT_FOUND")
    }

    private fun createDocument(target: Scope = scope, number: String = "DOC-${UUID.randomUUID().toString().take(8)}"): com.fasterxml.jackson.databind.JsonNode =
        write(target, "POST", "/documents", mapOf("number" to number, "title" to "설계 사양서"), target.editor, 201)

    private fun checkin(scope: Scope, documentId: String, login: String, name: String, bytes: ByteArray, note: String? = null): PdmReply {
        val file = MockMultipartFile("file", name, "text/plain", bytes)
        return upload(scope.path + "/documents/$documentId/checkin", login, scope.version, file, if (note == null) emptyMap() else mapOf("note" to note))
    }

    /** 체크아웃하고 체크인한 뒤 그 개정의 메모를 돌려준다. */
    private fun checkinWithNote(documentId: String, note: String?): String? {
        write(scope, "POST", "/documents/$documentId/checkout", null)
        val saved = checkin(scope, documentId, scope.editor, "note.txt", "x".toByteArray(), note).expect(200)
        assertThat(saved["scopeVersion"].asLong()).isEqualTo(++scope.version)
        return saved["result"]["revision"]["note"].textValue()
    }

    /** 최신순 메모. */
    private fun notes(documentId: String): List<String?> =
        get(scope, "/documents/$documentId/revisions")["items"].map { it["revision"]["note"].textValue() }

    /** 메모 없는 A.1을 발행하고 파일 없는 B.1을 만든 문서. */
    private fun newRevision(note: String?): String {
        val doc = createDocument()
        val documentId = doc["id"].asText()
        val actor = users.findActiveActor(scope.editor)!!
        TransactionTemplate(transactions).executeWithoutResult {
            listOf(LifecycleState.IN_REVIEW, LifecycleState.RELEASED).forEach {
                revisions.transition(doc["latestRevisionId"].asText(), it, PdmRefs.scope(scope.id), actor)
            }
        }
        val created = write(scope, "POST", "/documents/$documentId/revisions", mapOf("change" to "NEW_REVISION", "note" to note), status = 201)
        assertThat(created["revision"]["note"].textValue()).isEqualTo(note)
        return documentId
    }

    private fun storedFiles(): List<Path> {
        val root = Path.of(vaultProperties.root)
        if (!Files.isDirectory(root)) return emptyList()
        return Files.list(root).use { stream -> stream.filter { Files.isRegularFile(it) }.toList() }
    }

    private fun storedFileCount(): Long = storedFiles().size.toLong()

    private fun sha256(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
}
