package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmReply
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 프로젝트 취소 권한과 ECO 소유권을 실제 MySQL에서 HTTP 요청과 커밋 후 조회로 검증한다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlOwnerChangeTest : MysqlPdmFixture() {
    // 세 사용자는 같은 프로젝트의 PM이다. PDM 범위의 역할과는 별개다.
    private val pmA get() = scope.manager
    private val pmB get() = scope.editor
    private val pmC get() = scope.editor2

    private data class Project(val path: String, var version: Long)

    private fun project(): Project {
        val created = call("POST", "/projects", pmA, body = mapOf(
            "code" to "npd-${shortId()}", "name" to "소유자 변경", "startDate" to "2027-01-01", "endDate" to "2027-12-31",
            "members" to listOf(pmB, pmC).map { mapOf("userId" to uid(it), "role" to "PM") },
        )).expect(201)
        return Project("/projects/${created.id}", created["projectVersion"].asLong())
    }

    private fun Project.transfer(actor: String, target: String) {
        val changed = call("PUT", "$path/owner", actor, version, mapOf("ownerId" to uid(target))).expect(200)
        assertThat(changed["projectVersion"].asLong()).isEqualTo(version + 1)
        version++
        assertThat(call("GET", path, actor).expect(200)["ownerId"].asText()).isEqualTo(uid(target))
    }

    private fun Project.cancel(actor: String): PdmReply =
        call("POST", "$path/cancel", actor, version, mapOf("reason" to "완료"))

    @Test
    fun mysqlThirdPartyTransfersLeaveCancellationWithOriginalHolder() {
        val project = project()
        project.transfer(pmB, pmB)
        project.transfer(pmB, pmC)
        assertThat(call("GET", project.path, pmC).expect(200)["cancelOwnerId"].asText()).isEqualTo(uid(pmA))
        project.cancel(pmB).expect(403, "FORBIDDEN")
        project.cancel(pmC).expect(403, "FORBIDDEN")
        project.cancel(pmA).expect(200)
        assertThat(call("GET", project.path, pmA).expect(200)["status"].asText()).isEqualTo("CANCELLED")
    }

    @Test
    fun mysqlHolderCanTransferCancellationToTheCurrentOwner() {
        val project = project()
        project.transfer(pmB, pmC) // C는 소유자지만 A의 취소 권한까지 얻지는 않는다.
        project.cancel(pmC).expect(403, "FORBIDDEN")
        project.transfer(pmA, pmC) // 취소 권한자 A가 직접 C를 지정한다.
        assertThat(call("GET", project.path, pmC).expect(200)["cancelOwnerId"].isNull).isTrue()
        project.cancel(pmA).expect(403, "FORBIDDEN")
        project.cancel(pmB).expect(403, "FORBIDDEN")
        project.cancel(pmC).expect(200)
        assertThat(call("GET", project.path, pmC).expect(200)["status"].asText()).isEqualTo("CANCELLED")
    }

    @Test
    fun mysqlUppercaseOwnerIdsAreNotCanonicalEvenWhenDbMatchesThem() {
        val project = project()
        val target = part("CASE-OWNER")
        val uppercaseId = upper(uid(pmC))
        assertThat(count("select count(*) from core_user where id = ?", uppercaseId)).isEqualTo(1)
        val body = mapOf("ownerId" to uppercaseId)
        val failures = listOf(
            call("PUT", "${project.path}/owner", pmA, project.version, body),
            call("PUT", "${scope.path}/owners/PART/${target.id}", scope.manager, scope.version, body),
        )
        for (reply in failures) {
            val error = reply.expect(400, "INVALID_INPUT")
            assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() })
                .containsExactly("REFERENCE_NOT_FOUND" to "ownerId")
        }
        val savedProject = call("GET", project.path, pmA).expect(200)
        assertThat(savedProject["ownerId"].asText()).isEqualTo(uid(pmA))
        assertThat(savedProject["projectVersion"].asLong()).isEqualTo(project.version)
        val savedPart = get(scope, "/parts/${target.id}")
        assertThat(savedPart["item"]["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(savedPart["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    @Test
    fun mysqlSameVersionEcoSubmissionAndTransferCannotBothCommit() {
        val nextOwner = uid(scope.editor2)
        val approvers = approversOf(scope.approver)
        repeat(5) { round ->
            val target = part("RACE-PART-$round")
            val eco = eco("RACE-ECO-$round", ecoItem("PART", target.id, target.revisionId))
            val version = scope.version
            val ownerUrl = "${scope.path}/owners/ECO/$eco"
            val ownerBody = mapOf("ownerId" to nextOwner)

            val (submission, transfer) = race(
                { call("POST", "${scope.path}/ecos/$eco/submit", scope.editor, version, approvers) },
                { call("PUT", ownerUrl, scope.manager, version, ownerBody) },
            )

            assertThat(listOf(submission, transfer).count { it.status == 200 }).describedAs("round $round").isEqualTo(1)
            val saved = get(scope, "/ecos/$eco")
            assertThat(saved["scopeVersion"].asLong()).isEqualTo(version + 1)
            scope.version = version + 1
            val item = saved["item"]
            val pending = count("select count(*) from core_approval_request where subject_id = ? and status = 'PENDING'", eco)
            if (submission.status == 200) {
                transfer.expect(409, "STALE_VERSION")
                assertThat(item["ownerId"].asText()).isEqualTo(uid(scope.editor))
                assertThat(item["status"].asText()).isEqualTo("IN_REVIEW")
                assertThat(item["lastApprovalId"].asText()).isEqualTo(submission.json["result"]["lastApprovalId"].asText())
                assertThat(pending).isEqualTo(1)
                call("PUT", ownerUrl, scope.manager, scope.version, ownerBody).expect(409, "INVALID_TRANSITION")
            } else {
                submission.expect(403, "FORBIDDEN") // 소유자가 먼저 바뀌면 이전 소유자는 상신할 권한이 없다.
                assertThat(item["ownerId"].asText()).isEqualTo(nextOwner)
                assertThat(item["status"].asText()).isEqualTo("DRAFT")
                assertThat(item["lastApprovalId"].isNull).isTrue()
                assertThat(pending).isZero()
            }
        }
    }

    /** 잠금 순서를 고정해 상신 선행(소유자 변경 409 STALE_VERSION)과 소유자 변경 선행(상신 403 FORBIDDEN)을 모두 결정적으로 검증한다. */
    @Test
    fun mysqlEcoSubmissionAndTransferCommitDeterministicallyInBothOrders() {
        val nextOwner = uid(scope.editor2)
        val approvers = approversOf(scope.approver)
        val ownerBody = mapOf("ownerId" to nextOwner)

        // 1) 상신 선행 -> 소유자 변경 409 STALE_VERSION
        val part1 = part("DET-SUB-${shortId()}")
        val eco1 = eco("DET-ECO-SUB-${shortId()}", ecoItem("PART", part1.id, part1.revisionId))
        val version1 = scope.version
        val ownerUrl1 = "${scope.path}/owners/ECO/$eco1"
        val (submissionFirst, transferSecond) = runEcoOrder(
            eco1,
            first = { call("POST", "${scope.path}/ecos/$eco1/submit", scope.editor, version1, approvers) },
            second = { call("PUT", ownerUrl1, scope.manager, version1, ownerBody) },
        )
        submissionFirst.expect(200)
        transferSecond.expect(409, "STALE_VERSION")
        val saved1 = get(scope, "/ecos/$eco1")
        assertThat(saved1["scopeVersion"].asLong()).isEqualTo(version1 + 1)
        scope.version = version1 + 1
        assertThat(saved1["item"]["ownerId"].asText()).isEqualTo(uid(scope.editor))
        assertThat(saved1["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(saved1["item"]["lastApprovalId"].asText()).isEqualTo(submissionFirst.json["result"]["lastApprovalId"].asText())
        assertThat(count("select count(*) from core_approval_request where subject_id = ? and status = 'PENDING'", eco1)).isEqualTo(1)
        call("PUT", ownerUrl1, scope.manager, scope.version, ownerBody).expect(409, "INVALID_TRANSITION")

        // 2) 소유자 변경 선행 -> 상신 403 FORBIDDEN
        val part2 = part("DET-OWN-${shortId()}")
        val eco2 = eco("DET-ECO-OWN-${shortId()}", ecoItem("PART", part2.id, part2.revisionId))
        val version2 = scope.version
        val (transferFirst, submissionSecond) = runEcoOrder(
            eco2,
            first = { call("PUT", "${scope.path}/owners/ECO/$eco2", scope.manager, version2, ownerBody) },
            second = { call("POST", "${scope.path}/ecos/$eco2/submit", scope.editor, version2, approvers) },
        )
        transferFirst.expect(200)
        submissionSecond.expect(403, "FORBIDDEN")
        val saved2 = get(scope, "/ecos/$eco2")
        assertThat(saved2["scopeVersion"].asLong()).isEqualTo(version2 + 1)
        scope.version = version2 + 1
        assertThat(saved2["item"]["ownerId"].asText()).isEqualTo(nextOwner)
        assertThat(saved2["item"]["status"].asText()).isEqualTo("DRAFT")
        assertThat(saved2["item"]["lastApprovalId"].isNull).isTrue()
        assertThat(count("select count(*) from core_approval_request where subject_id = ? and status = 'PENDING'", eco2)).isZero()
    }

    private fun runEcoOrder(ecoId: String, first: () -> PdmReply, second: () -> PdmReply): Pair<PdmReply, PdmReply> {
        val executor = Executors.newFixedThreadPool(2)
        try {
            return MysqlLockWait.holdingConnection(dataSource) { holder ->
                holder.prepareStatement("select id from pdm_eco where id = ? for update").use {
                    it.setString(1, ecoId)
                    it.executeQuery().use { rows -> check(rows.next()) { "pdm_eco 행이 없습니다: $ecoId" } }
                }
                val mark = sql.mark()
                fun lockQueries(table: String) = sql.since(mark).statements.count { it.isForUpdate && it.touches(table) }
                val leading = executor.submit(Callable { first() })
                MysqlLockWait.awaitBlocked(leading) { lockQueries("pdm_eco") == 1 }
                val trailing = executor.submit(Callable { second() })
                MysqlLockWait.awaitBlocked(trailing) { lockQueries("pdm_scope") == 2 }
                assertThat(leading.isDone).isFalse()
                holder.rollback()
                leading.get(20, TimeUnit.SECONDS) to trailing.get(20, TimeUnit.SECONDS)
            }
        } finally {
            executor.shutdownNow()
        }
    }
}
