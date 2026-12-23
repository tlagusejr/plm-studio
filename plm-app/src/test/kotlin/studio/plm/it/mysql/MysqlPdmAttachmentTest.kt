package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.FileMetaInput
import studio.plm.core.revision.RevisionChange
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.vault.PdmDocument
import studio.plm.pdm.vault.PdmVaultStorage
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.sql.Connection
import java.sql.SQLException
import java.util.HexFormat
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

/**
 * 품목 PDF 첨부의 실제 MySQL 8.0 검증. 고정 참조, 해제, 유니크 제약, 잠금 순서, 정규 ID를 다룬다.
 *
 * 본문까지 확인하려고 이 클래스만 저장소를 켜고 전용 임시 디렉터리를 쓴다.
 */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPdmAttachmentTest(@Autowired private val storage: PdmVaultStorage) : MysqlPdmFixture() {

    private class Doc(val id: String, val revisionId: String, val fileId: String, val bytes: ByteArray)

    private class Item(val partId: String, val revisionId: String) {
        val path get() = "/parts/$partId/revisions/$revisionId/attachments"
    }

    @Test
    fun mysqlPdmAttachmentStaysPinnedAndIsCopiedToNewPartIteration() {
        val item = item()
        val doc = storedPdf("first")
        val linked = link(item, doc)
        val second = nextDocumentRevision(doc, "second")

        val listed = list(item).single()
        // linkedAt은 비교하지 않는다. 쓰기 응답은 DB가 마이크로초로 자르기 전의 값이다.
        listOf("id", "documentRevision", "file").forEach { assertThat(listed[it]).describedAs(it).isEqualTo(linked[it]) }
        assertThat(listed["documentRevision"]["revisionId"].asText()).isEqualTo(doc.revisionId).isNotEqualTo(second)
        assertThat(listed["file"]["sha256"].asText()).isEqualTo(sha256(doc.bytes))
        assertThat(content(item, linked.id)).isEqualTo(doc.bytes)

        val next = Item(item.partId, write(scope, "POST", "/parts/${item.partId}/revisions", newIteration(), scope.editor, 201).revisionId)
        val copied = list(next).single()
        assertThat(copied.id).isNotEqualTo(linked.id)
        assertThat(copied["partRevisionId"].asText()).isEqualTo(next.revisionId)
        assertThat(copied["documentRevision"]).isEqualTo(linked["documentRevision"])
        assertThat(copied["file"]).isEqualTo(linked["file"])
        assertThat(content(next, copied.id)).isEqualTo(doc.bytes)
        assertThat(list(item).single()).isEqualTo(listed)
        assertThat(pinned(next)).containsExactly(listOf(doc.id, doc.revisionId, doc.fileId, sha256(doc.bytes)))
        assertThat(pinned(item)).isEqualTo(pinned(next))
    }

    @Test
    fun mysqlPdmAttachmentUnlinkKeepsDocumentRevisionAndFile() {
        val item = item()
        val doc = storedPdf("keep")
        fun stored() = listOf("pdm_document" to doc.id, "core_revision" to doc.revisionId, "core_file_meta" to doc.fileId)
            .map { (table, id) -> jdbc.queryForMap("select * from $table where id = ?", id) }
        val before = stored()
        val attachmentId = link(item, doc).id

        assertThat(write(scope, "DELETE", "${item.path}/$attachmentId", null).id).isEqualTo(attachmentId)

        assertThat(list(item)).isEmpty()
        assertThat(count("select count(*) from pdm_part_attachment where id = ?", attachmentId)).isZero()
        call("GET", "${scope.path}${item.path}/$attachmentId/content", scope.viewer).expect(404, "NOT_FOUND")
        assertThat(stored()).isEqualTo(before)
        val download = call("GET", "${scope.path}/documents/${doc.id}/revisions/${doc.revisionId}/content", scope.viewer)
        download.expect(200)
        assertThat(download.raw.contentAsByteArray).isEqualTo(doc.bytes)
        assertThat(actions().filter { it.startsWith("PART_ATTACHMENT_") })
            .containsExactlyInAnyOrder("PART_ATTACHMENT_LINKED", "PART_ATTACHMENT_UNLINKED")
    }

    /** 서비스의 사전 중복 확인은 미커밋 행을 보지 못한다. 유니크 제약이 마지막 방어선인지 확인한다. */
    @Test
    fun mysqlPdmAttachmentUniqueViolationIsDuplicate() {
        val item = item()
        val doc = storedPdf("unique")
        val executor = Executors.newSingleThreadExecutor()
        var mysqlErrors = emptyList<Int>()

        val lost = try {
            dataSource.connection.use { holder ->
                holder.autoCommit = false
                try {
                    // FK 검사를 끄면 부모 행을 잠그지 않아 요청이 유니크 인덱스까지 간다.
                    holder.createStatement().use { it.execute("set session foreign_key_checks = 0") }
                    holder.insertAttachment(item, doc)
                    val mark = sql.mark()
                    val pending = executor.submit(
                        Callable {
                            val builder = request(HttpMethod.POST, "/api/v1${scope.path}${item.path}")
                                .header("X-Demo-User", scope.editor).header("If-Match", "\"${scope.version}\"")
                                .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body(doc)))
                            val result = mvc.perform(builder).andReturn()
                            mysqlErrors = generateSequence<Throwable>(result.resolvedException) { it.cause }.take(20)
                                .filterIsInstance<SQLException>().map { it.errorCode }.toList()
                            result.response.status to mapper.readTree(result.response.contentAsByteArray)["code"]?.asText()
                        },
                    )
                    awaitBlocked(pending) { sql.since(mark).statements.any { it.isInsert && it.touches("pdm_part_attachment") } }
                    holder.commit()
                    pending.get(20, TimeUnit.SECONDS)
                } finally {
                    holder.rollback()
                    holder.createStatement().use { it.execute("set session foreign_key_checks = 1") }
                }
            }
        } finally {
            executor.shutdownNow()
        }

        assertThat(lost).isEqualTo(409 to "DUPLICATE")
        assertThat(mysqlErrors).contains(DUPLICATE_ENTRY)
        assertThat(pinned(item)).hasSize(1)
        assertThat(actions()).doesNotContain("PART_ATTACHMENT_LINKED")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    /** 같은 버전의 해제와 새 반복을 양쪽 순서로 만든다. 늦은 쪽은 아무것도 바꾸지 못한다. */
    @Test
    fun mysqlPdmAttachmentUnlinkAndPartIterationAtSameVersionAreSerialized() {
        listOf(true, false).forEach { unlinkFirst ->
            val item = item()
            val doc = storedPdf("race-$unlinkFirst")
            val attachmentId = link(item, doc).id
            val version = scope.version
            val unlink = { call("DELETE", "${scope.path}${item.path}/$attachmentId", scope.editor, version) }
            val iterate = { call("POST", "${scope.path}/parts/${item.partId}/revisions", scope.editor, version, newIteration()) }

            val (won, lost) = inOrder(item.partId, if (unlinkFirst) unlink else iterate, if (unlinkFirst) iterate else unlink)

            won.expect(if (unlinkFirst) 200 else 201)
            lost.expect(409, "STALE_VERSION")
            scope.version++
            assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
            val revisionCount = get(scope, "/parts/${item.partId}/revisions")["items"].size()
            if (unlinkFirst) {
                assertThat(revisionCount).isEqualTo(1)
                assertThat(list(item)).isEmpty()
                val next = write(scope, "POST", "/parts/${item.partId}/revisions", newIteration(), scope.editor, 201)
                assertThat(list(Item(item.partId, next.revisionId))).isEmpty()
            } else {
                assertThat(revisionCount).isEqualTo(2)
                val next = Item(item.partId, won.json["result"].revisionId)
                assertThat(list(item).single().id).isEqualTo(attachmentId)
                assertThat(pinned(next)).isEqualTo(pinned(item))
                call("DELETE", "${scope.path}${item.path}/$attachmentId", scope.editor, scope.version).expect(409, "INVALID_TRANSITION")
                assertThat(list(item)).hasSize(1)
            }
        }
    }

    /** MY-1. MySQL은 대문자 ID도 같은 행으로 찾으므로 첨부 URL과 본문 ID는 서비스가 거절해야 한다. */
    @Test
    fun mysqlPdmAttachmentIdsMustBeCanonical() {
        val item = item()
        val doc = storedPdf("case")
        val attachmentId = link(item, doc).id
        val other = storedPdf("case-other")
        listOf(
            "pdm_scope" to scope.id, "pdm_part" to item.partId, "pdm_part_revision" to item.revisionId,
            "pdm_part_attachment" to attachmentId, "pdm_document" to other.id, "core_revision" to other.revisionId,
        ).forEach { (table, id) ->
            assertThat(count("select count(*) from $table where id = ?", upper(id))).describedAs("$table 의 ID collation").isEqualTo(1)
        }

        fun base(scopeId: String = scope.id, partId: String = item.partId, revisionId: String = item.revisionId) =
            "/pdm/scopes/$scopeId/parts/$partId/revisions/$revisionId/attachments"
        val bases = listOf(base(scopeId = upper(scope.id)), base(partId = upper(item.partId)), base(revisionId = upper(item.revisionId)))
        val requests = bases.flatMap {
            listOf(
                Triple("GET", it, null),
                Triple("GET", "$it/$attachmentId/content", null),
                Triple("POST", it, body(other)),
                Triple("DELETE", "$it/$attachmentId", null),
            )
        } + listOf(
            Triple("GET", "${base()}/${upper(attachmentId)}/content", null),
            Triple("DELETE", "${base()}/${upper(attachmentId)}", null),
            Triple("POST", base(), mapOf("documentId" to upper(other.id), "documentRevisionId" to other.revisionId)),
            Triple("POST", base(), mapOf("documentId" to other.id, "documentRevisionId" to upper(other.revisionId))),
        )

        val accepted = requests.mapNotNull { (method, url, body) ->
            val reply = call(method, url, scope.editor, if (method == "GET") null else scope.version, body)
            "$method $url -> ${reply.status}".takeUnless { reply.status == 404 && reply.json["code"].asText() == "NOT_FOUND" }
        }

        assertThat(accepted).describedAs("404가 아닌 대문자 ID 요청").isEmpty()
        assertThat(list(item).single().id).isEqualTo(attachmentId)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(content(item, attachmentId)).isEqualTo(doc.bytes)
        link(item, other)
    }

    // ---- 도구 ----

    private fun item(): Item {
        val created = part("ATT-${shortId()}")
        return Item(created.id, created.revisionId)
    }

    /** [storedDocument]와 같이 저장소와 core 서비스로 만들되, 본문을 실제 저장소에 두고 그 키와 해시를 기록한다. */
    private fun storedPdf(label: String): Doc = requireNotNull(
        tx.execute {
            val actor = users.findActiveActor(scope.editor)!!
            val number = "PDF-${shortId()}"
            val saved = documents.saveAndFlush(PdmDocument(scope.id, number, "도면 $label", actor.userId))
            val bytes = pdfBytes(label)
            val revision = revisions.create(
                CreateRevisionCommand(PdmRefs.ref(PdmRefs.DOCUMENT, saved.id), PdmRefs.scope(scope.id), null, fileOf(number, bytes), actor),
            )
            Doc(saved.id, revision.id, revision.file!!.id, bytes)
        },
    )

    private fun nextDocumentRevision(doc: Doc, label: String): String = requireNotNull(
        tx.execute {
            val actor = users.findActiveActor(scope.editor)!!
            revisions.create(
                CreateRevisionCommand(
                    PdmRefs.ref(PdmRefs.DOCUMENT, doc.id), PdmRefs.scope(scope.id), null, fileOf(label, pdfBytes(label)), actor,
                    RevisionChange.NEW_ITERATION,
                ),
            ).id
        },
    )

    private fun fileOf(name: String, bytes: ByteArray) =
        FileMetaInput("$name.pdf", bytes.size.toLong(), sha256(bytes), "application/pdf", storage.store(bytes))

    private fun pdfBytes(label: String): ByteArray = "%PDF-1.7\n% $label\n%%EOF\n".toByteArray()

    private fun sha256(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun body(doc: Doc) = mapOf("documentId" to doc.id, "documentRevisionId" to doc.revisionId)

    private fun newIteration() = mapOf("change" to "NEW_ITERATION")

    private fun link(item: Item, doc: Doc) = write(scope, "POST", item.path, body(doc), scope.editor, 201)

    private fun list(item: Item) = get(scope, item.path)["items"].toList()

    private fun content(item: Item, attachmentId: String): ByteArray {
        val reply = call("GET", "${scope.path}${item.path}/$attachmentId/content", scope.viewer)
        reply.expect(200)
        return reply.raw.contentAsByteArray
    }

    private fun actions() = get(scope, "/audit")["items"].map { it["action"].asText() }

    /** 저장된 고정 참조: 문서, 문서 개정, 파일, 해시. */
    private fun pinned(item: Item): List<List<String>> = jdbc.query(
        "select document_id, document_revision_id, file_id, sha256 from pdm_part_attachment where part_revision_id = ? order by document_id",
        { row, _ -> (1..4).map(row::getString) },
        item.revisionId,
    )

    /**
     * 품목 행을 다른 연결이 잠근 동안 [first]가 범위 잠금을 쥔 채 품목 잠금에서 멈추고, [second]가 범위 잠금에서 기다리게 한다.
     * 잠금을 풀면 항상 [first]가 먼저 커밋한다.
     */
    private fun inOrder(partId: String, first: () -> PdmReply, second: () -> PdmReply): Pair<PdmReply, PdmReply> {
        val executor = Executors.newFixedThreadPool(2)
        try {
            return dataSource.connection.use { holder ->
                holder.autoCommit = false
                try {
                    holder.prepareStatement("select id from pdm_part where id = ? for update").use {
                        it.setString(1, partId)
                        it.executeQuery().use { rows -> check(rows.next()) }
                    }
                    val mark = sql.mark()
                    fun lockQueries(table: String) = sql.since(mark).statements.count { it.isForUpdate && it.touches(table) }
                    val leading = executor.submit(Callable { first() })
                    awaitBlocked(leading) { lockQueries("pdm_part") == 1 }
                    val trailing = executor.submit(Callable { second() })
                    awaitBlocked(trailing) { lockQueries("pdm_scope") == 2 }
                    assertThat(leading.isDone).isFalse()
                    holder.rollback()
                    leading.get(20, TimeUnit.SECONDS) to trailing.get(20, TimeUnit.SECONDS)
                } finally {
                    holder.rollback()
                }
            }
        } finally {
            executor.shutdownNow()
        }
    }

    /** [reached]의 SQL이 실행을 시작한 뒤에도 [pending]이 끝나지 않고 기다리는지 확인한다. */
    private fun awaitBlocked(pending: Future<*>, reached: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4)
        while (!reached()) {
            check(System.nanoTime() < deadline && !pending.isDone) { "요청이 기대한 SQL에 도달하지 않았습니다." }
            Thread.sleep(20)
        }
        Thread.sleep(300)
        assertThat(pending.isDone).describedAs("잠금에서 기다리는 중").isFalse()
    }

    private fun Connection.insertAttachment(item: Item, doc: Doc) = prepareStatement(
        "insert into pdm_part_attachment (id, part_revision_id, document_id, document_revision_id, file_id, sha256, linked_by, " +
            "version, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, 0, utc_timestamp(6), utc_timestamp(6))",
    ).use { statement ->
        listOf(UUID.randomUUID().toString(), item.revisionId, doc.id, doc.revisionId, doc.fileId, sha256(doc.bytes), uid(scope.editor))
            .forEachIndexed { index, value -> statement.setString(index + 1, value) }
        check(statement.executeUpdate() == 1)
    }

    private companion object {
        const val DUPLICATE_ENTRY = 1062
        private val vaultRoot: Path = Files.createTempDirectory("plm-mysql-attachment-")

        @JvmStatic
        @DynamicPropertySource
        fun vaultProperties(registry: DynamicPropertyRegistry) {
            registry.add("plm.pdm.vault.enabled") { "true" }
            registry.add("plm.pdm.vault.root") { vaultRoot.toAbsolutePath().toString() }
        }

        @JvmStatic
        @AfterAll
        fun removeVault() {
            vaultRoot.toFile().deleteRecursively()
        }
    }
}
