package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.PlmStudioApplication
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.FileMetaInput
import studio.plm.core.revision.RevisionService
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmReply
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.vault.PdmDocument
import studio.plm.pdm.vault.PdmDocumentRepository
import java.sql.Connection
import java.util.Locale
import java.util.UUID
import javax.sql.DataSource

/**
 * 실제 빈·전체 마이그레이션·실제 MySQL 8.0 전용 스키마로 실행하는 구성. 대역을 쓰지 않는다.
 *
 * 실행 대상은 JUnit 태그로만 고르므로 각 테스트 클래스에 `@Tag("mysql")`을 직접 붙인다.
 */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@AutoConfigureMockMvc
@ActiveProfiles("test", "mysql")
@Import(SqlCaptureConfiguration::class)
annotation class MysqlPdmIntegrationTest

/** MySQL용 PDM 공통 도구. HTTP 호출과 버전 확인은 H2 통합 테스트와 같은 [PdmFixture]를 쓴다. */
abstract class MysqlPdmFixture : PdmFixture() {
    @Autowired lateinit var dataSource: DataSource
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var tx: TransactionTemplate
    @Autowired lateinit var revisions: RevisionService
    @Autowired lateinit var documents: PdmDocumentRepository

    lateinit var scope: Scope

    @BeforeEach
    fun prepareDedicatedMysql() {
        dataSource.connection.use {
            assertThat(it.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(it.catalog).isEqualTo("plm_test")
            assertThat(it.transactionIsolation).isEqualTo(Connection.TRANSACTION_REPEATABLE_READ)
        }
        scope = newScope()
    }

    fun count(sql: String, vararg args: Any): Int = requireNotNull(jdbc.queryForObject(sql, Int::class.java, *args))

    fun shortId(): String = UUID.randomUUID().toString().take(8)

    fun upper(id: String): String = id.uppercase(Locale.ROOT).also { assertThat(it).isNotEqualTo(id) }

    val JsonNode.id: String get() = this["id"].asText()
    val JsonNode.revisionId: String get() = this["revision"]["revisionId"].asText()

    fun part(number: String): JsonNode =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to "품목 $number", "unit" to "EA"), scope.editor, 201)

    /** BOM을 만들고 라인을 저장한 뒤 상세를 돌려준다. */
    fun bom(root: JsonNode, vararg lines: Map<String, Any?>): JsonNode {
        val created = write(scope, "POST", "/boms", mapOf("rootPartId" to root.id, "rootPartRevisionId" to root.revisionId), scope.editor, 201)
        return if (lines.isEmpty()) created else write(scope, "PUT", "/boms/${created.id}", bomBody(root, *lines), scope.editor)
    }

    fun bomBody(root: JsonNode, vararg lines: Map<String, Any?>) = mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines.toList())

    fun line(child: JsonNode, quantity: String, childBomRevisionId: String? = null, sortNo: Int = 1): Map<String, Any?> = mapOf(
        "sortNo" to sortNo, "childPartId" to child.id, "childPartRevisionId" to child.revisionId,
        "childBomRevisionId" to childBomRevisionId, "quantity" to quantity, "unit" to "EA",
    )

    /** mysql 프로파일은 문서 저장소를 끄므로 문서 쓰기 API가 404다. 조회 검증용 행만 저장소와 core 서비스로 만든다. */
    fun storedDocument(number: String, title: String = "문서 $number"): String = requireNotNull(
        tx.execute {
            val actor = users.findActiveActor(scope.editor)!!
            val saved = documents.saveAndFlush(PdmDocument(scope.id, number, title, actor.userId))
            val file = FileMetaInput("$number.txt", 5, "a".repeat(64), "text/plain", "server-key")
            revisions.create(CreateRevisionCommand(PdmRefs.ref(PdmRefs.DOCUMENT, saved.id), PdmRefs.scope(scope.id), null, file, actor))
            saved.id
        },
    )

    fun ecoItem(type: String, entityId: String, toRevisionId: String) = mapOf("entityType" to type, "entityId" to entityId, "toRevisionId" to toRevisionId)

    fun eco(number: String, vararg items: Map<String, Any?>): String {
        val id = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "변경 $number"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경 $number", "items" to items.toList()), scope.editor)
        return id
    }

    fun approversOf(vararg logins: String) = mapOf("approverIds" to logins.map { uid(it) })

    /** 상신하고 결재 ID를 돌려준다. */
    fun submit(ecoId: String, vararg approvers: String): String =
        write(scope, "POST", "/ecos/$ecoId/submit", approversOf(*approvers), scope.editor)["lastApprovalId"].asText()

    fun approve(approvalId: String, login: String, version: Long = scope.version): PdmReply =
        call("POST", "/approvals/$approvalId/approve", login, version, emptyMap<String, Any>())
}
