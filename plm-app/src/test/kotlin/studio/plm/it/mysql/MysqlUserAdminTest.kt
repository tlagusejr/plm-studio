package studio.plm.it.mysql

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmReply
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 사용자 관리의 동시 요청과 남은 일 개수를 실제 MySQL에서 확인한다. 경합은 각각 5회 반복한다. */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlUserAdminTest : MysqlPdmFixture() {
    private lateinit var admin: String

    private data class Saved(val role: String, val active: Boolean, val version: Long)

    @BeforeEach
    fun createAdmin() {
        admin = login(SystemRole.ADMIN)
    }

    private fun putRole(login: String, id: String, role: String, version: Long = 0) =
        call("PUT", "/admin/users/$id/role", login, version, mapOf("systemRole" to role))

    private fun putActive(login: String, id: String, active: Boolean, version: Long = 0) =
        call("PUT", "/admin/users/$id/active", login, version, mapOf("active" to active))

    private fun saved(id: String): Saved = jdbc.queryForObject(
        "select system_role, active, version from core_user where id = ?",
        { rs, _ -> Saved(rs.getString(1), rs.getBoolean(2), rs.getLong(3)) },
        id,
    )!!

    private fun audits(id: String) = count("select count(*) from core_audit_log where scope_module = 'CORE' and scope_id = 'USERS' and subject_id = ?", id)

    private fun List<PdmReply>.loser(): PdmReply {
        assertThat(count { it.status in 200..201 }).describedAs(map { it.json }.toString()).isEqualTo(1)
        return single { it.status >= 400 }
    }

    @Test
    fun mysqlAdminsDemotingEachOtherLeaveOneAdmin() {
        repeat(5) { round ->
            val (a, b) = List(2) { login(SystemRole.ADMIN) }
            val ids = listOf(uid(a), uid(b))
            race({ putRole(a, ids[1], "USER") }, { putRole(b, ids[0], "USER") }).loser().expect(403, "FORBIDDEN")
            assertThat(ids.map(::saved)).describedAs("round $round")
                .containsExactlyInAnyOrder(Saved("ADMIN", true, 0), Saved("USER", true, 1))
            assertThat(ids.sumOf(::audits)).isEqualTo(1)
        }
    }

    @Test
    fun mysqlAdminsDeactivatingEachOtherLeaveOneActiveAdmin() {
        repeat(5) { round ->
            val (a, b) = List(2) { login(SystemRole.ADMIN) }
            val ids = listOf(uid(a), uid(b))
            // 진 쪽이 인증을 통과하기 전에 비활성화됐으면 401, 그 뒤면 잠근 다음 403이다.
            val loser = race({ putActive(a, ids[1], false) }, { putActive(b, ids[0], false) }).loser()
            assertThat(loser.status to loser.json["code"].asText()).isIn(401 to "UNAUTHENTICATED", 403 to "FORBIDDEN")
            assertThat(ids.map(::saved)).describedAs("round $round")
                .containsExactlyInAnyOrder(Saved("ADMIN", true, 0), Saved("ADMIN", false, 1))
            assertThat(ids.sumOf(::audits)).isEqualTo(1)
        }
    }

    @Test
    fun mysqlSameVersionChangesToOneUserCommitOnce() {
        val other = login(SystemRole.ADMIN)
        repeat(5) { round ->
            val target = uid(login())
            race({ putRole(admin, target, "ADMIN") }, { putActive(other, target, false) }).loser().expect(409, "STALE_VERSION")
            assertThat(saved(target)).describedAs("round $round").isIn(Saved("ADMIN", true, 1), Saved("USER", false, 1))
            assertThat(audits(target)).isEqualTo(1)
        }
    }

    @Test
    fun mysqlSameLoginIsCreatedOnce() {
        val other = login(SystemRole.ADMIN)
        repeat(5) { round ->
            val name = "race-${UUID.randomUUID()}"
            fun create(by: String, login: String) =
                call("POST", "/admin/users", by, null, mapOf("login" to login, "displayName" to "동시 추가", "systemRole" to "USER"))
            race({ create(admin, name) }, { create(other, name.uppercase()) }).loser().expect(409, "DUPLICATE")
            assertThat(count("select count(*) from core_user where login = ?", name)).describedAs("round $round").isEqualTo(1)
            assertThat(audits(uid(name))).isEqualTo(1)
        }
    }

    @Test
    fun mysqlDeactivatingAnApproverDuringSubmissionStaysConsistent() {
        repeat(5) { round ->
            val target = part("DEACT-$round")
            val eco = eco("DEACT-ECO-$round", ecoItem("PART", target.id, target.revisionId))
            val approver = login()
            val approverId = uid(approver)
            write(scope, "PUT", "/members/$approverId", mapOf("role" to "APPROVER"), scope.manager)
            val version = scope.version
            val body = mapOf("approverIds" to listOf(approverId))

            val (submission, deactivation) = race(
                { call("POST", "${scope.path}/ecos/$eco/submit", scope.editor, version, body) },
                { putActive(admin, approverId, false) },
            )

            val described = "round $round ${submission.json} ${deactivation.json}"
            assertThat(submission.status to submission.json["code"]?.asText()).describedAs(described)
                .isIn(200 to null, 400 to "INVALID_INPUT", 409 to "LOCK_CONFLICT")
            assertThat(deactivation.status to deactivation.json["code"]?.asText()).describedAs(described).isIn(200 to null, 409 to "LOCK_CONFLICT")
            if (submission.status == 400) {
                assertThat(submission.json["violations"].map { it["code"].asText() }).containsExactly("APPROVER_NOT_ELIGIBLE")
            }

            val submitted = submission.status == 200
            val deactivated = deactivation.status == 200
            assertThat(count("select count(*) from core_approval_request where subject_id = ? and status = 'PENDING'", eco)).isEqualTo(if (submitted) 1 else 0)
            val saved = get(scope, "/ecos/$eco")
            assertThat(saved["item"]["status"].asText()).isEqualTo(if (submitted) "IN_REVIEW" else "DRAFT")
            assertThat(saved["scopeVersion"].asLong()).isEqualTo(if (submitted) version + 1 else version)
            assertThat(saved(approverId)).isEqualTo(if (deactivated) Saved("USER", false, 1) else Saved("USER", true, 0))
            assertThat(audits(approverId)).isEqualTo(if (deactivated) 1 else 0)
            assertThat(totals(approverId)).isEqualTo(if (submitted) mapOf("DECISION CORE/APPROVAL" to 1L) else emptyMap<String, Long>())
            scope.version = saved["scopeVersion"].asLong()
        }
    }

    /** 결재자 2명이 포함된 ECO 상신과 각 결재자 비활성화가 교차 실행돼도 데드락 없이 일관 상태를 유지한다. */
    @Test
    fun mysqlDeactivatingMultipleApproversDuringSubmissionStaysConsistentWithoutDeadlock() {
        val otherAdmin = login(SystemRole.ADMIN)
        repeat(5) { round ->
            val target = part("MULTI-DEACT-$round")
            val eco = eco("MULTI-ECO-$round", ecoItem("PART", target.id, target.revisionId))
            val (firstId, secondId) = List(2) { uid(login()) }.sorted()
            listOf(firstId, secondId).forEach { id ->
                write(scope, "PUT", "/members/$id", mapOf("role" to "APPROVER"), scope.manager)
            }
            // 짝수·홀수 라운드마다 결재자 순서를 뒤집어 교차 실행한다.
            val approverIds = if (round % 2 == 0) listOf(firstId, secondId) else listOf(secondId, firstId)
            val version = scope.version

            val (submission, deactivation1, deactivation2) = raceAll(
                { call("POST", "${scope.path}/ecos/$eco/submit", scope.editor, version, mapOf("approverIds" to approverIds)) },
                { putActive(admin, firstId, false) },
                { putActive(otherAdmin, secondId, false) },
            )

            val described = "round $round ${submission.json} ${deactivation1.json} ${deactivation2.json}"
            assertThat(submission.status to submission.json["code"]?.asText()).describedAs(described)
                .isIn(200 to null, 400 to "INVALID_INPUT")
            deactivation1.expect(200)
            deactivation2.expect(200)
            if (submission.status == 400) {
                assertThat(submission.json["violations"].map { it["code"].asText() }).containsOnly("APPROVER_NOT_ELIGIBLE")
                assertThat(submission.json["violations"].map { it["entityId"].asText() }).isNotEmpty().isSubsetOf(approverIds)
            }

            val submitted = submission.status == 200
            assertThat(count("select count(*) from core_approval_request where subject_id = ? and status = 'PENDING'", eco))
                .isEqualTo(if (submitted) 1 else 0)
            assertThat(
                count(
                    "select count(*) from core_approval_step s join core_approval_request r on r.id = s.request_id where r.subject_id = ?",
                    eco,
                ),
            ).isEqualTo(if (submitted) 2 else 0)
            val saved = get(scope, "/ecos/$eco")
            assertThat(saved["item"]["status"].asText()).isEqualTo(if (submitted) "IN_REVIEW" else "DRAFT")
            assertThat(saved["scopeVersion"].asLong()).isEqualTo(if (submitted) version + 1 else version)
            listOf(firstId, secondId).forEach { id ->
                assertThat(saved(id)).describedAs("$described user=$id").isEqualTo(Saved("USER", false, 1))
                assertThat(audits(id)).describedAs("$described user=$id").isEqualTo(1)
                assertThat(totals(id)).describedAs("$described user=$id")
                    .isEqualTo(if (submitted) mapOf("DECISION CORE/APPROVAL" to 1L) else emptyMap<String, Long>())
            }
            scope.version = saved["scopeVersion"].asLong()
        }

        // 결정적 교차 잠금: 상신이 1번 결재자 단계를 넣고 2번 결재자 행 잠금에서 대기하는 동안 1번 결재자 비활성화가 대기해도 데드락 없이 모두 커밋된다.
        val target = part("MULTI-LOCK-${shortId()}")
        val eco = eco("MULTI-LOCK-ECO-${shortId()}", ecoItem("PART", target.id, target.revisionId))
        val approver1Id = uid(login())
        val approver2Id = uid(login())
        listOf(approver1Id, approver2Id).forEach { id ->
            write(scope, "PUT", "/members/$id", mapOf("role" to "APPROVER"), scope.manager)
        }
        val version = scope.version
        val executor = Executors.newFixedThreadPool(2)
        val (submission, deactivation) = try {
            MysqlLockWait.holdingConnection(dataSource) { holder ->
                holder.prepareStatement("select id from core_user where id = ? for update").use {
                    it.setString(1, approver2Id)
                    it.executeQuery().use { rows -> check(rows.next()) { "core_user 행이 없습니다: $approver2Id" } }
                }
                val submitMark = sql.mark()
                val submitted = executor.submit(
                    Callable {
                        call("POST", "${scope.path}/ecos/$eco/submit", scope.editor, version, mapOf("approverIds" to listOf(approver1Id, approver2Id)))
                    },
                )
                MysqlLockWait.awaitBlocked(submitted) {
                    sql.since(submitMark).statements.count { it.isInsert && it.touches("core_approval_step") } == 2
                }
                val deactMark = sql.mark()
                val expectedUserLocks = if (uid(admin) < approver1Id) 2 else 1
                val deactivated = executor.submit(Callable { putActive(admin, approver1Id, false) })
                MysqlLockWait.awaitBlocked(deactivated) {
                    sql.since(deactMark).statements.count { it.isForUpdate && it.touches("core_user") } == expectedUserLocks
                }
                assertThat(submitted.isDone).isFalse()
                holder.rollback()
                submitted.get(20, TimeUnit.SECONDS) to deactivated.get(20, TimeUnit.SECONDS)
            }
        } finally {
            executor.shutdownNow()
        }

        submission.expect(200)
        deactivation.expect(200)
        val saved = get(scope, "/ecos/$eco")
        assertThat(saved["item"]["status"].asText()).isEqualTo("IN_REVIEW")
        assertThat(saved["scopeVersion"].asLong()).isEqualTo(version + 1)
        scope.version = version + 1
        assertThat(
            count(
                "select count(*) from core_approval_step s join core_approval_request r on r.id = s.request_id where r.subject_id = ?",
                eco,
            ),
        ).isEqualTo(2)
        assertThat(saved(approver1Id)).isEqualTo(Saved("USER", false, 1))
        assertThat(saved(approver2Id)).isEqualTo(Saved("USER", true, 0))
        assertThat(audits(approver1Id)).isEqualTo(1)
        assertThat(totals(approver1Id)).isEqualTo(mapOf("DECISION CORE/APPROVAL" to 1L))
        assertThat(totals(approver2Id)).isEqualTo(mapOf("DECISION CORE/APPROVAL" to 1L))
    }

    private fun raceAll(vararg ops: () -> PdmReply): List<PdmReply> {
        val barrier = CyclicBarrier(ops.size)
        val pool = Executors.newFixedThreadPool(ops.size)
        try {
            return ops.map { op -> pool.submit(Callable { barrier.await(10, TimeUnit.SECONDS); op() }) }
                .map { it.get(30, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun mysqlRemainingWorkIsCountedLikeH2() {
        val editor = uid(scope.editor)
        val parts = (6 downTo 1).map { part("WORK-$it") }
        bom(parts[0])
        storedDocument("WORK-DOC")
        val eco = eco("WORK-ECO", ecoItem("PART", parts[1].id, parts[1].revisionId))
        submit(eco, scope.approver, scope.approver2)
        write(scope, "POST", "/ecrs", mapOf("number" to "WORK-ECR", "title" to "요청", "reason" to "사유"), scope.editor, 201)
        // mysql 프로파일은 문서 저장소를 끄므로 체크아웃 행은 직접 넣는다.
        val document = jdbc.queryForObject("select id from pdm_document where scope_id = ?", String::class.java, scope.id)!!
        jdbc.update(
            "insert into pdm_document_checkout (document_id, user_id, checked_out_at, base_revision_id) select ?, ?, now(6), id from core_revision where owner_id = ?",
            document, editor, document,
        )
        val released = part("WORK-0")
        approve(submit(eco("WORK-DONE", ecoItem("PART", released.id, released.revisionId)), scope.approver), scope.approver).expect(200)

        assertThat(totals(editor)).isEqualTo(
            mapOf(
                "SUBMISSION CORE/APPROVAL" to 1L, "CHECKOUT PDM/DOCUMENT" to 1L, "OWNERSHIP PDM/PART" to 6L, "OWNERSHIP PDM/BOM" to 1L,
                "OWNERSHIP PDM/DOCUMENT" to 1L, "OWNERSHIP PDM/ECO" to 1L, "OWNERSHIP PDM/ECR" to 1L,
            ),
        )
        val samples = groups(editor).getValue("OWNERSHIP PDM/PART")["samples"]
        assertThat(samples.map { it["title"].asText() }).isEqualTo((1..5).map { "WORK-$it 품목 WORK-$it" })
        assertThat(totals(uid(scope.approver2))).describedAs("아직 차례가 아닌 결재").isEqualTo(mapOf("DECISION CORE/APPROVAL" to 1L))
        assertThat(totals(uid(scope.manager))).isEqualTo(mapOf("SOLE_MANAGER PDM/SCOPE" to 1L, "OWNERSHIP PDM/SCOPE" to 1L))

        val (pm, member) = List(2) { login() }
        val project = call("POST", "/projects", pm, null, mapOf(
            "code" to "wk-${shortId()}", "name" to "남은 일", "startDate" to "2027-01-01", "endDate" to "2027-12-31",
            "members" to listOf(mapOf("userId" to uid(member), "role" to "MEMBER")),
        )).expect(201)
        val path = "/projects/${project.id}"
        val gate = call("GET", "$path/gates", pm).expect(200)["items"][0].id
        val owned = mapOf("title" to "담당", "ownerId" to uid(member))
        var version = project["projectVersion"].asLong()
        for ((suffix, body) in listOf(
            "tasks" to mapOf("title" to "작업", "sortNo" to 1, "assigneeId" to uid(member), "startDate" to "2027-01-01", "endDate" to "2027-01-02"),
            "deliverables" to owned + mapOf("gateId" to gate, "required" to true),
            "tickets" to owned + mapOf("kind" to "ISSUE", "severity" to "LOW", "blocking" to false),
        )) version = call("POST", "$path/$suffix", pm, version, body).expect(201)["projectVersion"].asLong()
        assertThat(totals(uid(pm))).isEqualTo(mapOf("SOLE_MANAGER PMS/PROJECT" to 1L, "OWNERSHIP PMS/PROJECT" to 1L))
        assertThat(totals(uid(member))).isEqualTo(
            mapOf("OWNERSHIP PMS/DELIVERABLE" to 1L, "OWNERSHIP PMS/TICKET" to 1L, "ASSIGNMENT PMS/TASK" to 1L),
        )
    }

    private fun groups(userId: String): Map<String, JsonNode> = call("GET", "/admin/users/$userId/work", admin).expect(200)["groups"]
        .associateBy { "${it["kind"].asText()} ${it["module"].asText()}/${it["entityType"].asText()}" }

    private fun totals(userId: String): Map<String, Long> = groups(userId).mapValues { it.value["total"].asLong() }
}
