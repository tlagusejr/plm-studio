package studio.plm.it.pdm.part

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.mock.web.MockMultipartFile
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PartAttachmentLink
import studio.plm.pdm.part.PartAttachmentService
import studio.plm.pdm.shared.PdmVaultProperties
import java.io.OutputStream
import java.io.RandomAccessFile
import java.lang.management.ManagementFactory
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID

/** 품목 개정의 PDF 첨부를 실제 Vault 저장소·H2 마이그레이션·ECO 발행까지 HTTP로 확인한다. */
@PdmIntegrationTest
class PartAttachmentHttpTest : PdmFixture() {
    @Autowired lateinit var jdbc: JdbcTemplate

    @Autowired lateinit var vaultProperties: PdmVaultProperties

    @Autowired lateinit var attachments: PartAttachmentService

    @Autowired lateinit var transactions: PlatformTransactionManager

    private lateinit var scope: Scope

    private data class Doc(val id: String, val revisionId: String)

    private data class Part(val id: String, val revisionId: String) {
        val path get() = "/parts/$id/revisions/$revisionId/attachments"
    }

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `PDF-01 첨부는 문서 개정과 SHA-256을 고정하고 문서가 개정돼도 바뀌지 않는다`() {
        val part = createPart()
        val first = pdfBytes("first")
        val doc = pdfDocument(first, "조립 도면 \"v1\".pdf")

        val created = link(part, doc)
        assertThat(created["documentRevision"]["revisionId"].asText()).isEqualTo(doc.revisionId)
        assertThat(created["documentRevision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(created["file"]["sha256"].asText()).isEqualTo(sha256(first))
        assertThat(created["file"]["sizeBytes"].asInt()).isEqualTo(first.size)
        assertThat(created["linkedBy"].asText()).isEqualTo(uid(scope.editor))
        assertThat(created.toString()).doesNotContain("storageKey").doesNotContain(vaultProperties.root)
        assertThat(storedNames().none { created.toString().contains(it) }).isTrue()

        // 문서가 새 반복을 만들어도 첨부는 연결 당시의 개정과 본문을 가리킨다.
        val second = pdfBytes("second")
        checkin(doc.id, "v2.pdf", second)
        val listed = list(part, scope.viewer)["items"].single()
        assertThat(listed["documentRevision"]["revisionId"].asText()).isEqualTo(doc.revisionId)
        assertThat(listed["file"]["sha256"].asText()).isEqualTo(sha256(first))
        assertThat(content(part, listed["id"].asText(), scope.viewer).raw.contentAsByteArray).isEqualTo(first)

        // 새 품목 개정은 직전 첨부 참조를 그대로 복사하고, 이전 개정의 첨부는 남는다.
        val next = newIteration(part)
        val copied = list(next)["items"].single()
        assertThat(copied["id"].asText()).isNotEqualTo(listed["id"].asText())
        assertThat(copied["partRevisionId"].asText()).isEqualTo(next.revisionId)
        assertThat(copied["documentRevision"]["revisionId"].asText()).isEqualTo(doc.revisionId)
        assertThat(copied["file"]["sha256"].asText()).isEqualTo(sha256(first))
        assertThat(list(part)["items"].single()["id"].asText()).isEqualTo(listed["id"].asText())
        assertThat(content(next, copied["id"].asText()).raw.contentAsByteArray).isEqualTo(first)
    }

    @Test
    fun `PDF-02 응답은 PDF 형식과 안전한 Content-Disposition, nosniff, no-store를 갖는다`() {
        val part = createPart()
        val bytes = pdfBytes("headers")
        val attachmentId = link(part, pdfDocument(bytes, "도면 \"a\";b.pdf"))["id"].asText()
        val base = "${scope.path}${part.path}/$attachmentId/content"

        mapOf("" to "attachment", "?disposition=attachment" to "attachment", "?disposition=inline" to "inline").forEach { (query, type) ->
            val reply = call("GET", base + query, scope.viewer)
            reply.expect(200)
            val raw = reply.raw
            assertThat(raw.contentType).isEqualTo("application/pdf")
            val disposition = raw.getHeader("Content-Disposition")!!
            assertThat(disposition).startsWith("$type;").contains("filename*=UTF-8''%EB%8F%84%EB%A9%B4%20%22a%22%3Bb.pdf")
            assertThat(disposition).doesNotContain("\r").doesNotContain("\n")
            assertThat(raw.getHeader("X-Content-Type-Options")).isEqualTo("nosniff")
            assertThat(raw.getHeader("Cache-Control")).isEqualTo("private, no-store")
            assertThat(raw.contentLength).isEqualTo(bytes.size)
            assertThat(raw.contentAsByteArray).isEqualTo(bytes)
        }
        val invalid = call("GET", "$base?disposition=INLINE", scope.viewer).expect(400, "INVALID_INPUT")
        assertThat(invalid["violations"].single()["code"].asText()).isEqualTo("INVALID_FORMAT")

        // 화면은 application/pdf만 받겠다고 보낸다. 그래도 오류는 공통 JSON이다.
        val missing = mvc.perform(
            get("/api/v1${scope.path}${part.path}/${UUID.randomUUID()}/content")
                .header("X-Demo-User", scope.viewer)
                .accept(MediaType.APPLICATION_PDF),
        ).andReturn().response
        assertThat(missing.status).isEqualTo(404)
        assertThat(mapper.readTree(missing.contentAsByteArray)["code"].asText()).isEqualTo("NOT_FOUND")
    }

    @Test
    fun `PDF-03 멤버와 ADMIN은 읽고 품목 초안 소유자만 첨부를 바꾼다`() {
        val part = createPart()
        val doc = pdfDocument()
        val attachmentId = link(part, doc)["id"].asText()
        val other = pdfDocument()
        val admin = login(SystemRole.ADMIN)

        listOf(scope.manager, scope.editor2, scope.approver, scope.viewer, admin).forEach { reader ->
            assertThat(list(part, reader)["items"]).hasSize(1)
            content(part, attachmentId, reader).expect(200)
        }
        call("GET", scope.path + part.path, scope.outsider).expect(403, "FORBIDDEN")
        content(part, attachmentId, scope.outsider).expect(403, "FORBIDDEN")
        call("GET", scope.path + part.path, null).expect(401, "UNAUTHENTICATED")
        call("GET", "${scope.path}${part.path}/$attachmentId/content", null).expect(401, "UNAUTHENTICATED")

        listOf(scope.manager, scope.editor2, scope.approver, scope.viewer, admin, scope.outsider).forEach { writer ->
            call("POST", scope.path + part.path, writer, scope.version, body(other)).expect(403, "FORBIDDEN")
            call("DELETE", "${scope.path}${part.path}/$attachmentId", writer, scope.version).expect(403, "FORBIDDEN")
        }
        // 행위 권한은 버전보다 먼저 확인한다.
        call("POST", scope.path + part.path, scope.viewer, scope.version - 1, body(other)).expect(403, "FORBIDDEN")
        call("POST", scope.path + part.path, null, scope.version, body(other)).expect(401, "UNAUTHENTICATED")
        assertThat(list(part)["items"]).hasSize(1)
        assertThat(version()).isEqualTo(scope.version)
    }

    @Test
    fun `PDF-04 비표준 ID와 다른 부모·다른 범위 ID는 구분 없이 404다`() {
        val part = createPart()
        val doc = pdfDocument()
        val attachmentId = link(part, doc)["id"].asText()
        val sibling = createPart()
        val otherScope = newScope()
        val foreign = pdfDocument(target = otherScope)
        val missing = UUID.randomUUID().toString()
        val fileless = write(scope, "POST", "/documents", mapOf("number" to "NOFILE", "title" to "파일 없음"), scope.editor, 201)

        val badLists = listOf(
            "/parts/${part.id.uppercase()}/revisions/${part.revisionId}/attachments",
            "/parts/${part.id}/revisions/${part.revisionId.uppercase()}/attachments",
            "/parts/${part.id}/revisions/${sibling.revisionId}/attachments",
            "/parts/$missing/revisions/${part.revisionId}/attachments",
            "/parts/${part.id}/revisions/latest/attachments",
        )
        badLists.forEach { path ->
            call("GET", scope.path + path, scope.viewer).expect(404, "NOT_FOUND")
            call("POST", scope.path + path, scope.editor, scope.version, body(doc)).expect(404, "NOT_FOUND")
        }
        call("GET", "/pdm/scopes/${scope.id.uppercase()}${part.path}", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", otherScope.path + part.path, otherScope.viewer).expect(404, "NOT_FOUND")

        listOf(attachmentId.uppercase(), missing).forEach { id ->
            content(part, id).expect(404, "NOT_FOUND")
            call("DELETE", "${scope.path}${part.path}/$id", scope.editor, scope.version).expect(404, "NOT_FOUND")
        }
        content(sibling, attachmentId).expect(404, "NOT_FOUND")
        call("DELETE", "${scope.path}${sibling.path}/$attachmentId", scope.editor, scope.version).expect(404, "NOT_FOUND")

        val another = pdfDocument()
        listOf(
            foreign,
            Doc(another.id, doc.revisionId),
            Doc(another.id.uppercase(), another.revisionId),
            Doc(another.id, another.revisionId.uppercase()),
            Doc(another.id, missing),
            Doc(another.id, part.revisionId),
            Doc(fileless["id"].asText(), fileless["latestRevisionId"].asText()),
        ).forEach { bad ->
            call("POST", scope.path + sibling.path, scope.editor, scope.version, body(bad)).expect(404, "NOT_FOUND")
            // 참조가 없으면 권한이나 버전보다 먼저 404다.
            call("POST", scope.path + sibling.path, scope.viewer, scope.version - 1, body(bad)).expect(404, "NOT_FOUND")
        }
        assertThat(list(sibling)["items"]).isEmpty()
        assertThat(version()).isEqualTo(scope.version)
    }

    @Test
    fun `PDF-05 PDF가 아닌 파일은 400이고 아무것도 남기지 않는다`() {
        val part = createPart()
        val rejected = listOf(
            pdfDocument(name = "drawing.txt"),
            pdfDocument(name = "drawing.pdf.exe"),
            pdfDocument(mime = "text/html"),
            pdfDocument(bytes = "<html>%PDF-</html>".toByteArray()),
            pdfDocument(bytes = " %PDF-1.7".toByteArray()),
            pdfDocument(bytes = "%PDF".toByteArray()),
            pdfDocument(bytes = ByteArray(0)),
        )
        val before = version()
        rejected.forEach { doc ->
            val error = call("POST", scope.path + part.path, scope.editor, scope.version, body(doc)).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].single()["code"].asText()).isEqualTo("INVALID_FORMAT")
            assertThat(error.toString()).doesNotContain(vaultProperties.root)
        }
        call("POST", scope.path + part.path, scope.editor, scope.version, mapOf("documentId" to rejected[0].id)).expect(400, "INVALID_INPUT")
        call("POST", scope.path + part.path, scope.editor, null, body(rejected[0])).expect(400, "INVALID_INPUT")
        assertThat(list(part)["items"]).isEmpty()
        assertThat(version()).isEqualTo(before)
        assertThat(actions()).doesNotContain("PART_ATTACHMENT_LINKED")

        // 허용하는 선언 형식: 빈 값, application/pdf, application/octet-stream. 뒤에 붙은 파라미터는 무시한다(PDF-15). 확장자 대소문자는 구분하지 않는다.
        listOf(
            pdfDocument(mime = ""),
            pdfDocument(mime = "application/octet-stream"),
            pdfDocument(name = "UPPER.PDF"),
        ).forEach { link(part, it) }
        val limit = ByteArray(20 * 1024 * 1024).also { pdfBytes("limit").copyInto(it) }
        link(part, pdfDocument(limit))
        assertThat(list(part)["items"]).hasSize(4)
    }

    @Test
    fun `PDF-06 중복과 낡은 버전, 작성 중이 아닌 개정의 변경은 409이고 발행 규칙은 그대로다`() {
        val part = createPart()
        val doc = pdfDocument()
        val attachmentId = link(part, doc)["id"].asText()

        call("POST", scope.path + part.path, scope.editor, scope.version, body(doc)).expect(409, "DUPLICATE")
        checkin(doc.id, "next.pdf", pdfBytes("next"))
        val latestDocRevision = get(scope, "/documents/${doc.id}")["item"]["latestRevisionId"].asText()
        call("POST", scope.path + part.path, scope.editor, scope.version, body(Doc(doc.id, latestDocRevision))).expect(409, "DUPLICATE")
        val other = pdfDocument()
        call("POST", scope.path + part.path, scope.editor, scope.version - 1, body(other)).expect(409, "STALE_VERSION")
        call("DELETE", "${scope.path}${part.path}/$attachmentId", scope.editor, scope.version - 1).expect(409, "STALE_VERSION")

        val next = newIteration(part)
        val nextAttachment = list(next)["items"].single()["id"].asText()
        call("POST", scope.path + part.path, scope.editor, scope.version, body(other)).expect(409, "INVALID_TRANSITION")
        call("DELETE", "${scope.path}${part.path}/$attachmentId", scope.editor, scope.version).expect(409, "INVALID_TRANSITION")

        // 첨부 문서가 미발행이어도 품목 ECO는 상신·발행된다.
        val ecoId = write(scope, "POST", "/ecos", mapOf("number" to "ECO-PDF", "title" to "발행", "reason" to "첨부"), scope.editor, 201)["id"].asText()
        val item = mapOf("entityType" to "PART", "entityId" to next.id, "toRevisionId" to next.revisionId)
        write(scope, "PUT", "/ecos/$ecoId", mapOf("title" to "발행", "items" to listOf(item)), scope.editor)
        val approvalId = write(scope, "POST", "/ecos/$ecoId/submit", mapOf("approverIds" to listOf(uid(scope.approver))), scope.editor)["lastApprovalId"].asText()
        call("POST", scope.path + next.path, scope.editor, scope.version, body(other)).expect(409, "INVALID_TRANSITION")
        call("DELETE", "${scope.path}${next.path}/$nextAttachment", scope.editor, scope.version).expect(409, "INVALID_TRANSITION")
        val approved = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, mapOf("comment" to "승인")).expect(200)
        scope.version = approved["projectVersion"].asLong()

        assertThat(get(scope, "/parts/${next.id}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(get(scope, "/documents/${doc.id}")["item"]["revision"]["state"].asText()).isEqualTo("IN_WORK")
        call("POST", scope.path + next.path, scope.editor, scope.version, body(other)).expect(409, "INVALID_TRANSITION")
        call("DELETE", "${scope.path}${next.path}/$nextAttachment", scope.editor, scope.version).expect(409, "INVALID_TRANSITION")
        content(next, nextAttachment).expect(200)

        val revised = revise(next, "NEW_REVISION")
        assertThat(list(revised)["items"].single()["documentRevision"]["revisionId"].asText()).isEqualTo(doc.revisionId)
        assertThat(list(next)["items"].single()["id"].asText()).isEqualTo(nextAttachment)
        assertThat(version()).isEqualTo(scope.version)
    }

    @Test
    fun `PDF-07 해제는 연결만 지우고 문서와 파일은 남기며 연결·해제를 감사한다`() {
        val part = createPart()
        val bytes = pdfBytes("keep")
        val doc = pdfDocument(bytes)
        val files = storedNames()
        val attachmentId = link(part, doc)["id"].asText()
        assertThat(storedNames()).isEqualTo(files)

        val removed = write(scope, "DELETE", "${part.path}/$attachmentId", null)
        assertThat(removed["id"].asText()).isEqualTo(attachmentId)
        assertThat(list(part)["items"]).isEmpty()
        content(part, attachmentId).expect(404, "NOT_FOUND")
        assertThat(storedNames()).isEqualTo(files)
        val download = call("GET", "${scope.path}/documents/${doc.id}/revisions/${doc.revisionId}/content", scope.viewer)
        download.expect(200)
        assertThat(download.raw.contentAsByteArray).isEqualTo(bytes)

        val logs = get(scope, "/audit")["items"].filter { it["action"].asText().startsWith("PART_ATTACHMENT_") }
        assertThat(logs.map { it["action"].asText() }).containsExactlyInAnyOrder("PART_ATTACHMENT_LINKED", "PART_ATTACHMENT_UNLINKED")
        logs.forEach { log ->
            assertThat(log["actorId"].asText()).isEqualTo(uid(scope.editor))
            assertThat(log["subjectRef"]["entityType"].asText()).isEqualTo("PART")
            assertThat(log["subjectRef"]["entityId"].asText()).isEqualTo(part.id)
            assertThat(log["subjectRef"]["revisionId"].asText()).isEqualTo(part.revisionId)
            assertThat("${log["beforeState"].asText()}${log["afterState"].asText()}").contains(sha256(bytes))
        }
        link(part, doc)
    }

    @Test
    fun `PDF-08 동시 연결은 한 건만 성공하고 실패한 트랜잭션은 연결·감사·버전을 모두 되돌린다`() {
        val part = createPart()
        val doc = pdfDocument()
        val expected = scope.version
        val replies = race(
            { call("POST", scope.path + part.path, scope.editor, expected, body(doc)) },
            { call("POST", scope.path + part.path, scope.editor, expected, body(doc)) },
        )
        assertThat(replies.map { it.status }).containsExactlyInAnyOrder(201, 409)
        assertThat(replies.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
        scope.version = expected + 1
        assertThat(version()).isEqualTo(scope.version)
        assertThat(rows(part)).isEqualTo(1)

        val other = pdfDocument()
        val before = scope.version
        val actor = users.findActiveActor(scope.editor)!!
        assertThatThrownBy {
            TransactionTemplate(transactions).execute {
                attachments.link(scope.id, part.id, part.revisionId, actor, before, PartAttachmentLink(other.id, other.revisionId))
                error("바깥 트랜잭션 실패")
            }
        }.isInstanceOf(IllegalStateException::class.java)
        assertThat(rows(part)).isEqualTo(1)
        assertThat(version()).isEqualTo(before)
        assertThat(actions().count { it == "PART_ATTACHMENT_LINKED" }).isEqualTo(1)
    }

    @Test
    fun `PDF-15 파라미터가 붙은 PDF MIME은 받고 PDF가 아닌 형식은 계속 거절한다`() {
        val part = createPart()
        val rejected = listOf("text/html; charset=utf-8", "text/plain;application/pdf", "application/pdfx; charset=binary", "; charset=binary")
        rejected.forEach { mime ->
            val doc = pdfDocument(mime = mime)
            val error = call("POST", scope.path + part.path, scope.editor, scope.version, body(doc)).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].single()["code"].asText()).describedAs(mime).isEqualTo("INVALID_FORMAT")
        }
        listOf("application/pdf; charset=binary", "APPLICATION/PDF ;name=a.pdf", "application/octet-stream; x=1").forEach { mime ->
            val attachmentId = link(part, pdfDocument(mime = mime))["id"].asText()
            content(part, attachmentId).expect(200)
        }
        assertThat(list(part)["items"]).hasSize(3)
    }

    @Test
    fun `PDF-16 disposition 형식은 범위·소속 404와 권한 403 뒤에 400으로 본다`() {
        val part = createPart()
        val attachmentId = link(part, pdfDocument())["id"].asText()
        val bad = "?disposition=window"
        val url = "${scope.path}${part.path}/$attachmentId/content$bad"
        val missing = UUID.randomUUID().toString()

        call("GET", url, null).expect(401, "UNAUTHENTICATED")
        call("GET", "/pdm/scopes/$missing${part.path}/$attachmentId/content$bad", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", url, scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "${scope.path}${part.path}/$missing/content$bad", scope.outsider).expect(403, "FORBIDDEN")
        call("GET", "${scope.path}${part.path}/$missing/content$bad", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/parts/$missing/revisions/${part.revisionId}/attachments/$attachmentId/content$bad", scope.viewer)
            .expect(404, "NOT_FOUND")
        val error = call("GET", url, scope.viewer).expect(400, "INVALID_INPUT")
        assertThat(error["violations"].single()["field"].asText()).isEqualTo("disposition")
    }

    @Test
    fun `PDF-17 연결과 본문 확인은 저장 파일을 통째로 메모리에 올리지 않는다`() {
        val actor = users.findActiveActor(scope.editor)!!
        fun link(part: Part, doc: Doc): String {
            val result = attachments.link(scope.id, part.id, part.revisionId, actor, scope.version, PartAttachmentLink(doc.id, doc.revisionId))
            scope.version = result.scopeVersion
            return result.result.id
        }
        // 본문은 열어야 읽히므로 응답처럼 끝까지 흘려보낸다.
        fun open(part: Part, id: String): Long =
            attachments.content(scope.id, part.id, part.revisionId, id, actor).open().stream.use { it.transferTo(OutputStream.nullOutputStream()) }
        // 첫 호출의 클래스 적재·질의 준비 비용은 재지 않는다.
        val warm = createPart()
        open(warm, link(warm, pdfDocument()))

        val smallPart = createPart()
        val smallBytes = pdfBytes("small")
        val smallDoc = pdfDocument(smallBytes)
        lateinit var smallAttachmentId: String
        val smallLinkBytes = allocatedBytes { smallAttachmentId = link(smallPart, smallDoc) }
        var smallSent = 0L
        val smallOpenBytes = allocatedBytes { smallSent = open(smallPart, smallAttachmentId) }
        assertThat(smallSent).isEqualTo(smallBytes.size.toLong())

        val part = createPart()
        val doc = pdfDocument(ByteArray(20 * 1024 * 1024).also { pdfBytes("limit").copyInto(it) })
        lateinit var attachmentId: String
        val largeLinkBytes = allocatedBytes { attachmentId = link(part, doc) }
        assertThat(largeLinkBytes).isLessThan(ALLOCATION_LIMIT)
        assertThat(largeLinkBytes - smallLinkBytes)
            .describedAs("20MiB와 작은 PDF의 link 힙 할당 증분")
            .isLessThan(DELTA_ALLOCATION_LIMIT)
        var sent = 0L
        val largeOpenBytes = allocatedBytes { sent = open(part, attachmentId) }
        assertThat(largeOpenBytes).isLessThan(ALLOCATION_LIMIT)
        assertThat(largeOpenBytes - smallOpenBytes)
            .describedAs("20MiB와 작은 PDF의 open 힙 할당 증분")
            .isLessThan(DELTA_ALLOCATION_LIMIT)
        assertThat(sent).isEqualTo(20L * 1024 * 1024)

        // 기록보다 커진 저장 파일은 읽기 전에 크기로 거절한다.
        val before = storedNames()
        val grown = pdfDocument()
        val stored = Path.of(vaultProperties.root).resolve((storedNames() - before).single())
        RandomAccessFile(stored.toFile(), "rw").use { it.setLength(64L * 1024 * 1024) }
        val other = createPart()
        assertThat(
            allocatedBytes {
                assertThatThrownBy { link(other, grown) }.isInstanceOfSatisfying(PlmException::class.java) {
                    assertThat(it.violations.single().code).isEqualTo(ViolationCode.FILE_TOO_LARGE)
                }
            },
        ).isLessThan(ALLOCATION_LIMIT)
    }

    /** 이 스레드가 [block]을 실행하며 할당한 힙 바이트. */
    private fun allocatedBytes(block: () -> Unit): Long {
        val threads = ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
        val before = threads.getThreadAllocatedBytes(Thread.currentThread().threadId())
        block()
        return threads.getThreadAllocatedBytes(Thread.currentThread().threadId()) - before
    }

    @Test
    fun `STEP 파일을 PDF와 함께 연결하고 하나만 해제할 수 있다`() {
        val part = createPart()
        val pdf = pdfDocument()
        val step = stepDocument(name = "받침대.step")
        val pdfLink = link(part, pdf)
        val linked = link(part, step)
        assertThat(linked["file"]["fileName"].asText()).isEqualTo("받침대.step")
        assertThat(linked["file"]["sha256"].asText()).isEqualTo(sha256(stepBytes("default")))
        assertThat(linked["documentRevision"]["revisionId"].asText()).isEqualTo(step.revisionId)
        assertThat(linked.fieldNames().asSequence().toSet()).isEqualTo(pdfLink.fieldNames().asSequence().toSet())
        assertThat(list(part)["items"].map { it["documentId"].asText() }).containsExactlyInAnyOrder(pdf.id, step.id)

        // 하나만 풀어도 다른 연결, 두 문서와 저장된 파일은 그대로다.
        val stored = storedNames()
        write(scope, "DELETE", "${part.path}/${pdfLink["id"].asText()}", null)
        assertThat(list(part)["items"].map { it["documentId"].asText() }).containsExactly(step.id)
        content(part, linked["id"].asText()).expect(200)
        assertThat(storedNames()).isEqualTo(stored)
        assertThat(actions()).containsOnlyOnce("PART_ATTACHMENT_UNLINKED")
    }

    @Test
    fun `STEP 본문은 inline을 요청해도 내려받기로만 보낸다`() {
        val part = createPart()
        val bytes = stepBytes("model")
        val id = link(part, stepDocument(bytes, name = "bracket.stp", mime = "model/step"))["id"].asText()
        val path = "${scope.path}${part.path}/$id/content"
        listOf("", "?disposition=attachment", "?disposition=inline").forEach { query ->
            val response = call("GET", path + query, scope.viewer)
            response.expect(200)
            assertThat(response.raw.contentAsByteArray).isEqualTo(bytes)
            assertThat(response.raw.contentType).isEqualTo("application/octet-stream")
            assertThat(response.raw.getHeader("Content-Disposition")).describedAs(query).startsWith("attachment;").contains("bracket.stp")
            assertThat(response.raw.getHeader("X-Content-Type-Options")).isEqualTo("nosniff")
            assertThat(response.raw.getHeader("Cache-Control")).contains("no-store").contains("private")
        }
        // PDF만 받겠다고 해도 PDF로 바꿔 보내지 않는다.
        val asPdf = mvc.perform(
            get("/api/v1$path?disposition=inline").header("X-Demo-User", scope.viewer).accept(MediaType.APPLICATION_PDF),
        ).andReturn().response
        assertThat(asPdf.contentType).isNotEqualTo("application/pdf")
        assertThat(asPdf.getHeader("Content-Disposition").orEmpty()).doesNotStartWith("inline")
        call("GET", "$path?disposition=open", scope.viewer).expect(400, "INVALID_INPUT")
        call("GET", "$path?disposition=inline", scope.outsider).expect(403, "FORBIDDEN")
    }

    @Test
    fun `STEP이 아닌 파일은 400이고 아무것도 남기지 않는다`() {
        val part = createPart()
        val rejected = listOf(
            stepDocument(bytes = pdfBytes("이름만 STEP")),
            stepDocument(bytes = "<html>ISO-10303-21;</html>".toByteArray()),
            stepDocument(bytes = " ISO-10303-21;".toByteArray()),
            stepDocument(bytes = "ISO-10303-21".toByteArray()),
            stepDocument(bytes = ByteArray(0)),
            stepDocument(name = "model.step.exe"),
            stepDocument(name = "model.igs"),
            stepDocument(mime = "text/html"),
            stepDocument(mime = "application/pdf"),
            // 확장자가 형식을 정하므로 내용이 STEP이어도 이름이 PDF면 PDF로 검사한다.
            stepDocument(name = "model.pdf", mime = "application/octet-stream"),
        )
        val before = version()
        rejected.forEach { doc ->
            val error = call("POST", scope.path + part.path, scope.editor, scope.version, body(doc)).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].single()["code"].asText()).isEqualTo("INVALID_FORMAT")
        }
        assertThat(list(part)["items"]).isEmpty()
        assertThat(rows(part)).isZero()
        assertThat(version()).isEqualTo(before)
        assertThat(actions()).doesNotContain("PART_ATTACHMENT_LINKED")

        val accepted = listOf("", "model/step", "application/step", "application/x-step; charset=binary", "application/octet-stream")
        accepted.forEach { link(part, stepDocument(mime = it)) }
        link(part, stepDocument(name = "UPPER.STP"))
        assertThat(list(part)["items"]).hasSize(accepted.size + 1)
    }

    @Test
    fun `STEP 연결은 문서와 품목이 개정돼도 처음 파일을 가리키고 새 품목 개정에 복사된다`() {
        val part = createPart()
        val first = stepBytes("v1")
        val doc = stepDocument(first)
        val original = link(part, doc)
        checkin(doc.id, "model.step", stepBytes("v2"), "model/step")

        val next = newIteration(part)
        val copied = list(next)["items"].single()
        listOf(part to original, next to copied).forEach { (owner, attachment) ->
            assertThat(attachment["documentRevision"]["revisionId"].asText()).isEqualTo(doc.revisionId)
            assertThat(attachment["file"]["sha256"].asText()).isEqualTo(sha256(first))
            assertThat(content(owner, attachment["id"].asText()).also { it.expect(200) }.raw.contentAsByteArray).isEqualTo(first)
        }

        write(scope, "DELETE", "${next.path}/${copied["id"].asText()}", null)
        assertThat(list(next)["items"]).isEmpty()
        assertThat(list(part)["items"].single()["id"].asText()).isEqualTo(original["id"].asText())
    }

    private fun createPart(): Part {
        val number = "P-${UUID.randomUUID().toString().take(8)}"
        val created = write(scope, "POST", "/parts", mapOf("number" to number, "name" to "부품", "unit" to "EA"), scope.editor, 201)
        return Part(created["id"].asText(), created["latestRevisionId"].asText())
    }

    private fun newIteration(part: Part): Part = revise(part, "NEW_ITERATION")

    private fun revise(part: Part, change: String): Part {
        val created = write(scope, "POST", "/parts/${part.id}/revisions", mapOf("change" to change), scope.editor, 201)
        return Part(part.id, created["latestRevisionId"].asText())
    }

    /** 문서를 만들고 첫 체크인으로 파일을 붙인다. */
    private fun pdfDocument(
        bytes: ByteArray = pdfBytes("default"),
        name: String = "drawing.pdf",
        mime: String = "application/pdf",
        target: Scope = scope,
    ): Doc {
        val number = "D-${UUID.randomUUID().toString().take(8)}"
        val id = write(target, "POST", "/documents", mapOf("number" to number, "title" to "도면"), target.editor, 201)["id"].asText()
        return Doc(id, checkin(id, name, bytes, mime, target))
    }

    private fun stepDocument(bytes: ByteArray = stepBytes("default"), name: String = "model.step", mime: String = "model/step"): Doc =
        pdfDocument(bytes, name, mime)

    private fun checkin(documentId: String, name: String, bytes: ByteArray, mime: String = "application/pdf", target: Scope = scope): String {
        write(target, "POST", "/documents/$documentId/checkout", null)
        val uploaded = upload(
            "${target.path}/documents/$documentId/checkin", target.editor, target.version,
            MockMultipartFile("file", name, mime, bytes),
        ).expect(200)
        target.version = uploaded["scopeVersion"].asLong()
        return uploaded["result"]["latestRevisionId"].asText()
    }

    private fun body(doc: Doc) = mapOf("documentId" to doc.id, "documentRevisionId" to doc.revisionId)

    private fun link(part: Part, doc: Doc): JsonNode = write(scope, "POST", part.path, body(doc), scope.editor, 201)

    private fun list(part: Part, login: String = scope.viewer): JsonNode = get(scope, part.path, login)

    private fun content(part: Part, attachmentId: String, login: String = scope.viewer): PdmReply =
        call("GET", "${scope.path}${part.path}/$attachmentId/content", login)

    private fun version(): Long = get(scope)["scopeVersion"].asLong()

    private fun actions(): List<String> = get(scope, "/audit")["items"].map { it["action"].asText() }

    private fun rows(part: Part): Int =
        jdbc.queryForObject("select count(*) from pdm_part_attachment where part_revision_id = ?", Int::class.java, part.revisionId)!!

    private fun storedNames(): Set<String> =
        Files.list(Path.of(vaultProperties.root)).use { stream -> stream.map { it.fileName.toString() }.toList().toSet() }

    private fun pdfBytes(label: String): ByteArray = "%PDF-1.7\n% $label\n%%EOF\n".toByteArray()

    /** 머리말만 있는 짧은 합성 STEP. 실제 모델이 아니다. */
    private fun stepBytes(label: String): ByteArray =
        "ISO-10303-21;\nHEADER;\n/* $label */\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n".toByteArray()

    private fun sha256(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
    private companion object {
        /** 20MB 파일을 다루는 호출의 할당 상한. 파일을 통째로 읽으면 넘는다. */
        // 앞서 돈 테스트에 따라 같은 코드의 할당량이 바뀌어 8MiB를 가끔 넘었다.
        // 파일이 20MiB라 통째로 올리면 12MiB로도 여전히 실패한다.
        const val ALLOCATION_LIMIT = 12L * 1024 * 1024
        /** 작은 PDF 대비 20MiB PDF 처리 시 허용하는 힙 할당 증분 상한(20MiB보다 훨씬 작음). */
        const val DELTA_ALLOCATION_LIMIT = 4L * 1024 * 1024
    }
}
