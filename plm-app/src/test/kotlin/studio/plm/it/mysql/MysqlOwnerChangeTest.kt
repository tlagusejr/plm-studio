package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmReply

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
}
