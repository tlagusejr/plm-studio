package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.revision.LifecycleState
import studio.plm.pdm.api.PdmRefs
import java.io.File

/**
 * tools/checks의 배포 전 점검 SQL을 실제 MySQL 8.0의 합성 데이터로 확인한다.
 *
 * 스키마를 다른 테스트와 함께 쓰므로 결과는 이 테스트의 범위만 골라 비교한다.
 */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPredeployChecksTest : MysqlPdmFixture() {
    @Autowired lateinit var txManager: PlatformTransactionManager

    @Test
    fun mysqlPredeployChecksAreSingleSelectsThatShowNoBusinessText() {
        val files = File(System.getProperty("plm.repo.root"), "tools/checks").listFiles { file -> file.extension == "sql" }!!
        assertThat(files.map { it.name }).containsExactlyInAnyOrder(ECO, OVER_LIMIT, DEEPEST)
        files.forEach { file ->
            val statement = statement(file.name)
            assertThat(statement).describedAs(file.name).startsWithIgnoringCase(if (file.name == ECO) "select" else "with recursive")
            assertThat(statement).describedAs(file.name).doesNotContain(";")
            assertThat(Regex("""\b(insert|update|delete|replace|create|alter|drop|truncate|call|set|into|lock|for)\b""", RegexOption.IGNORE_CASE).find(statement))
                .describedAs(file.name).isNull()
            assertThat(Regex("""\b(name|title|reason|note|description)\b""", RegexOption.IGNORE_CASE).find(statement)).describedAs(file.name).isNull()
        }
    }

    @Test
    fun mysqlPredeployEcoCheckFindsOnlyReviewsWhoseFromRevisionIsOutdated() {
        val tag = shortId()
        // 정상 1: 첫 발행. 정상 2: 변경 전 개정이 최근 발행본.
        eco("PRE-FIRST-$tag", item(part("PF-$tag"))).also { submit(it, scope.approver) }
        val current = releasedPart("PC-$tag")
        val currentNext = revise(current, "NEW_REVISION")
        eco("PRE-CURRENT-$tag", item(current, from = current.revisionId, to = currentNext)).also { submit(it, scope.approver) }
        // 문제: 결재 중에 같은 품목의 이전 반복이 발행됐다.
        val outdated = releasedPart("PO-$tag")
        val intervening = revise(outdated, "NEW_REVISION")
        val target = revise(outdated, "NEW_ITERATION")
        val blockedEco = eco("PRE-OUTDATED-$tag", item(outdated, from = outdated.revisionId, to = target))
        val approvalId = submit(blockedEco, scope.approver)
        assertThat(check(ECO)).describedAs("발행이 끼어들기 전").isEmpty()
        releaseDirectly(intervening)

        val found = check(ECO).single()

        assertThat(found["eco_id"]).isEqualTo(blockedEco)
        assertThat(found["eco_number"]).isEqualTo("PRE-OUTDATED-$tag".uppercase())
        assertThat(found["entity_type"]).isEqualTo("PART")
        assertThat(found["entity_id"]).isEqualTo(outdated.id)
        assertThat(found["from_revision_id"]).isEqualTo(outdated.revisionId)
        assertThat(found["latest_released_revision_id"]).isEqualTo(intervening)
        // 앱도 같은 ECO를 막는다. 반려해 초안이 되면 더는 나오지 않는다.
        approve(approvalId, scope.approver).expect(409, "RELEASE_BLOCKED")
        val rejected = call("POST", "/approvals/$approvalId/reject", scope.approver, scope.version, mapOf("comment" to "재상신")).expect(200)
        scope.version = rejected["projectVersion"].asLong()
        assertThat(check(ECO)).isEmpty()
    }

    @Test
    fun mysqlPredeployBomChecksFindOnlyTooDeepBomsAndEndOnCycles() {
        val tag = shortId()
        val chain = chain(tag, 101)
        val atLimit = chain[1]
        val overLimit = chain[0]
        call("GET", "${scope.path}/boms/${atLimit.id}/tree", scope.viewer).expect(200)
        call("GET", "${scope.path}/boms/${overLimit.id}/tree", scope.viewer).expect(400, "INVALID_INPUT")

        val found = check(OVER_LIMIT).single()

        assertThat(found["bom_id"]).isEqualTo(overLimit.id)
        assertThat(found["root_part_number"]).isEqualTo("D$tag-0".uppercase())
        assertThat(found["bom_revision_id"]).isEqualTo(overLimit.revisionId)
        assertThat(found["depth"].toString()).isEqualTo("101")
        assertThat(found["revision_sequence_no"].toString()).isEqualTo("1").isEqualTo(found["latest_sequence_no"].toString())
        assertThat(check(DEEPEST).first()["bom_revision_id"]).isEqualTo(overLimit.revisionId)
        assertThat(check(DEEPEST).map { it["depth"].toString().toInt() }).isEqualTo((101 downTo 92).toList())

        // API가 막는 순환을 DB에 직접 만든다. 두 BOM이 서로를 가리킨다.
        val a = part("CA-$tag")
        val b = part("CB-$tag")
        val bomB = bom(b, line(part("CL-$tag"), "1"))
        val bomA = bom(a, line(b, "1", bomB.revisionId))
        jdbc.update(
            "update pdm_bom_line set child_part_id = ?, child_part_revision_id = ?, child_bom_revision_id = ? where bom_revision_id = ?",
            a.id, a.revisionId, bomA.revisionId, bomB.revisionId,
        )
        try {
            assertThat(check(OVER_LIMIT).map { it["bom_revision_id"] to it["depth"].toString() }).containsExactlyInAnyOrder(
                bomA.revisionId to "900", bomB.revisionId to "900", overLimit.revisionId to "101",
            )
        } finally {
            // 같은 스키마를 쓰는 다른 테스트에 순환을 남기지 않는다.
            jdbc.update("update pdm_bom_line set child_bom_revision_id = null where bom_revision_id = ?", bomB.revisionId)
        }
    }

    private fun statement(file: String): String =
        File(System.getProperty("plm.repo.root"), "tools/checks/$file").readLines().filterNot { it.trimStart().startsWith("--") }
            .joinToString("\n").trim().removeSuffix(";")

    /** 읽기 전용 트랜잭션에서 실행하고 이 범위의 행만 돌려준다. */
    private fun check(file: String): List<Map<String, Any?>> {
        val readOnly = TransactionTemplate(txManager).apply { isReadOnly = true }
        val rows = readOnly.execute {
            assertThatThrownBy { jdbc.update("update pdm_scope set name = name where id = ?", scope.id) }.hasStackTraceContaining("read-only")
            jdbc.queryForList(statement(file))
        }!!
        return rows.filter { it["scope_id"] == scope.id }
    }

    /** 깊이 [depth]부터 1까지의 BOM. 첫 번째가 가장 깊다. */
    private fun chain(tag: String, depth: Int): List<JsonNode> {
        val parts = List(depth + 1) { part("D$tag-$it") }
        var child: JsonNode? = null
        return (depth - 1 downTo 0).map { index ->
            bom(parts[index], line(parts[index + 1], "1", child?.revisionId)).also { child = it }
        }.reversed()
    }

    private fun item(part: JsonNode, from: String? = null, to: String = part.revisionId) =
        ecoItem("PART", part.id, to) + ("fromRevisionId" to from)

    private fun releasedPart(number: String): JsonNode = part(number).also { created ->
        val approved = approve(submit(eco("REL-$number", item(created)), scope.approver), scope.approver).expect(200)
        scope.version = approved["projectVersion"].asLong()
    }

    private fun revise(part: JsonNode, change: String): String =
        write(scope, "POST", "/parts/${part.id}/revisions", mapOf("change" to change), scope.editor, 201)["latestRevisionId"].asText()

    /** 결재 중 끼어든 발행. API로는 만들 수 없어 실제 개정 서비스로 이전 반복을 직접 발행한다. */
    private fun releaseDirectly(revisionId: String) {
        val actor = users.findActiveActor(scope.manager)!!
        tx.executeWithoutResult {
            revisions.transition(revisionId, LifecycleState.IN_REVIEW, PdmRefs.scope(scope.id), actor)
            revisions.transition(revisionId, LifecycleState.RELEASED, PdmRefs.scope(scope.id), actor)
        }
    }

    private companion object {
        const val ECO = "eco-needs-resubmit.sql"
        const val OVER_LIMIT = "bom-depth-over-limit.sql"
        const val DEEPEST = "bom-depth-deepest.sql"
    }
}
