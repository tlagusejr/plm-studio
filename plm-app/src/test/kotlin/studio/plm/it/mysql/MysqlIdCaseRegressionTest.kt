package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import studio.plm.it.pdm.PdmReply

/**
 * MY-1 회귀. MySQL의 `utf8mb4_0900_ai_ci`는 대문자로 바꾼 ID도 같은 행으로 찾지만 서비스 코드의 비교는 대소문자를 구분한다.
 *
 * 대문자 ID는 H2와 같이 "없는 ID"로 거절해야 한다. H2는 원래 거절하므로 실제 MySQL에서만 의미가 있다.
 */
@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlIdCaseRegressionTest : MysqlPdmFixture() {

    /** 이 테스트의 전제: DB 자체는 대문자 ID를 같은 행으로 찾는다. */
    private fun assertDatabaseIgnoresCase(table: String, id: String) =
        assertThat(count("select count(*) from $table where id = ?", upper(id))).describedAs("$table 의 ID collation").isEqualTo(1)

    private fun PdmReply.outcome() = if (status < 400) "$status" else "$status ${json["code"].asText()}"

    // ---- 소유자 보호 ----

    @Test
    fun mysqlPdmOwnerCannotBeRemovedByUppercaseId() {
        val ownerId = uid(scope.manager)
        val otherManager = login()
        write(scope, "PUT", "/members/${uid(otherManager)}", mapOf("role" to "MANAGER"), scope.manager)
        assertDatabaseIgnoresCase("core_user", ownerId)

        val removed = call("DELETE", "${scope.path}/members/${upper(ownerId)}", otherManager, scope.version)

        assertThat(removed.outcome()).describedAs("대문자 소유자 ID 해제").isEqualTo("404 NOT_FOUND")
        assertThat(count("select count(*) from pdm_scope_member where scope_id = ? and user_id = ?", scope.id, ownerId)).isEqualTo(1)
        assertThat(get(scope, login = scope.manager)["myRole"].asText()).isEqualTo("MANAGER")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)

        call("PUT", "${scope.path}/members/${upper(ownerId)}", otherManager, scope.version, mapOf("role" to "VIEWER")).expect(400, "INVALID_INPUT")
        assertThat(get(scope, login = scope.manager)["myRole"].asText()).isEqualTo("MANAGER")
        val exact = call("DELETE", "${scope.path}/members/$ownerId", otherManager, scope.version).expect(409, "REFERENCE_IN_USE")
        assertThat(exact["violations"].map { it["code"].asText() }).contains("OWNER_ROLE_FIXED")

        // 소유자가 아닌 멤버도 정규 ID로만 해제된다.
        val viewerId = uid(scope.viewer)
        call("DELETE", "${scope.path}/members/${upper(viewerId)}", otherManager, scope.version).expect(404, "NOT_FOUND")
        assertThat(write(scope, "DELETE", "/members/$viewerId", null, otherManager)["id"].asText()).isEqualTo(viewerId)
    }

    @Test
    fun mysqlPmsOwnerCannotBeRemovedByUppercaseId() {
        val project = project()
        val ownerId = uid(project.owner)
        assertDatabaseIgnoresCase("core_user", ownerId)

        val removed = call("DELETE", "${project.path}/members/${upper(ownerId)}", project.otherPm, project.version)

        assertThat(removed.outcome()).describedAs("대문자 소유자 ID 해제").isEqualTo("404 NOT_FOUND")
        assertThat(count("select count(*) from pms_project_member where project_id = ? and user_id = ?", project.id, ownerId)).isEqualTo(1)
        val seen = call("GET", project.path, project.owner).expect(200)
        assertThat(seen["myRole"].asText()).isEqualTo("PM")
        assertThat(seen["projectVersion"].asLong()).isEqualTo(project.version)

        call("PUT", "${project.path}/members/${upper(ownerId)}", project.otherPm, project.version, mapOf("role" to "VIEWER")).expect(400, "INVALID_INPUT")
        assertThat(call("GET", project.path, project.owner).expect(200)["myRole"].asText()).isEqualTo("PM")
        val exact = call("DELETE", "${project.path}/members/$ownerId", project.otherPm, project.version).expect(409, "REFERENCE_IN_USE")
        assertThat(exact["violations"].map { it["code"].asText() }).containsExactly("OWNER_ROLE_FIXED")
    }

    // ---- PDM 데이터 경로 ----

    @Test
    fun mysqlPdmChildBomRevisionIdMustBeCanonical() {
        val top = part("TOP")
        val sub = part("SUB")
        val leaf = part("LEAF")
        val subBom = bom(sub, line(leaf, "2"))
        val topBom = bom(top)
        val url = "${scope.path}/boms/${topBom.id}"
        assertDatabaseIgnoresCase("pdm_bom_revision", subBom.revisionId)

        val rejected = call("PUT", url, scope.editor, scope.version, bomBody(top, line(sub, "1", upper(subBom.revisionId))))

        assertThat(rejected.outcome()).describedAs("대문자 childBomRevisionId 저장").isEqualTo("404 NOT_FOUND")
        assertThat(get(scope, "/boms/${topBom.id}")["item"]["lines"]).isEmpty()

        write(scope, "PUT", "/boms/${topBom.id}", bomBody(top, line(sub, "1", subBom.revisionId)), scope.editor)
        val path = get(scope, "/parts/${leaf.id}/where-used")["items"].single()["steps"]
        assertThat(path.map { it["rootPartNumber"].asText() }).containsExactly("SUB", "TOP")
    }

    @Test
    fun mysqlPdmRootPartRevisionIdMustBeCanonical() {
        val root = part("ROOT")
        assertDatabaseIgnoresCase("pdm_part_revision", root.revisionId)
        val body = mapOf("rootPartId" to root.id, "rootPartRevisionId" to upper(root.revisionId))

        val rejected = call("POST", "${scope.path}/boms", scope.editor, scope.version, body)

        assertThat(rejected.outcome()).describedAs("대문자 rootPartRevisionId로 BOM 생성").isEqualTo("404 NOT_FOUND")
        val created = bom(root)
        call("PUT", "${scope.path}/boms/${created.id}", scope.editor, scope.version, mapOf("rootPartRevisionId" to upper(root.revisionId), "lines" to emptyList<Any>()))
            .expect(404, "NOT_FOUND")
        assertThat(get(scope, "/boms")["items"].map { it["id"].asText() }).containsExactly(created.id)
        assertThat(count("select count(*) from pdm_bom_view where scope_id = ?", scope.id)).isEqualTo(1)
    }

    @Test
    fun mysqlPdmScopeIdMustBeCanonicalOnWrite() {
        assertDatabaseIgnoresCase("pdm_scope", scope.id)
        val body = mapOf("number" to "UPPER-SCOPE", "name" to "대문자 범위", "unit" to "EA")

        val rejected = call("POST", "/pdm/scopes/${upper(scope.id)}/parts", scope.editor, scope.version, body)

        assertThat(rejected.outcome()).describedAs("대문자 scopeId로 품목 생성").isEqualTo("404 NOT_FOUND")
        assertThat(count("select count(*) from pdm_part where scope_id = ?", scope.id)).isZero()
        val created = part("UPPER-SCOPE")
        val stored = jdbc.queryForObject("select scope_id from pdm_part where id = ?", String::class.java, created.id)
        assertThat(stored).isEqualTo(scope.id)
        bom(created)
    }

    @Test
    fun mysqlPdmEcoSubmitWithUppercaseScopeDoesNotHideApproval() {
        val target = part("ECO-PART")
        val ecoId = eco("ECO-CASE", ecoItem("PART", target.id, target.revisionId))

        val rejected = call("POST", "/pdm/scopes/${upper(scope.id)}/ecos/$ecoId/submit", scope.editor, scope.version, approversOf(scope.approver))

        assertThat(rejected.outcome()).describedAs("대문자 scopeId로 ECO 상신").isEqualTo("404 NOT_FOUND")
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("DRAFT")

        val approvalId = submit(ecoId, scope.approver)
        assertThat(call("GET", "/approvals?box=mine", scope.approver).expect(200)["items"].map { it["id"].asText() }).containsExactly(approvalId)
        call("GET", "/approvals/$approvalId", scope.approver).expect(200)
    }

    @Test
    fun mysqlPdmBodyIdsMustBeCanonical() {
        val root = part("BODY-ROOT")
        val child = part("BODY-CHILD")
        val rootBom = bom(root)
        val ecoId = eco("ECO-BODY", ecoItem("PART", child.id, child.revisionId))
        val before = scope.version

        fun send(method: String, suffix: String, body: Any) =
            call(method, scope.path + suffix, scope.editor, get(scope)["scopeVersion"].asLong(), body).outcome()

        fun items(vararg item: Map<String, Any?>) = mapOf("title" to "본문 ID", "items" to item.toList())
        val outcomes = mapOf(
            "rootPartId" to send("POST", "/boms", mapOf("rootPartId" to upper(child.id), "rootPartRevisionId" to child.revisionId)),
            "childPartId" to send("PUT", "/boms/${rootBom.id}", bomBody(root, line(child, "1") + ("childPartId" to upper(child.id)))),
            "childPartRevisionId" to
                send("PUT", "/boms/${rootBom.id}", bomBody(root, line(child, "1") + ("childPartRevisionId" to upper(child.revisionId)))),
            "entityId" to send("PUT", "/ecos/$ecoId", items(ecoItem("PART", upper(child.id), child.revisionId))),
            "toRevisionId" to send("PUT", "/ecos/$ecoId", items(ecoItem("PART", child.id, upper(child.revisionId)))),
            "fromRevisionId" to
                send("PUT", "/ecos/$ecoId", items(ecoItem("PART", child.id, child.revisionId) + ("fromRevisionId" to upper(child.revisionId)))),
            "approverIds" to send("POST", "/ecos/$ecoId/submit", mapOf("approverIds" to listOf(upper(uid(scope.approver))))),
        )

        assertThat(outcomes.filterKeys { it != "approverIds" }.filterValues { it != "404 NOT_FOUND" }).describedAs("거절되지 않은 본문 ID").isEmpty()
        assertThat(outcomes["approverIds"]).isEqualTo("400 INVALID_INPUT")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
    }

    @Test
    fun mysqlPdmPathAndQueryIdsMustBeCanonical() {
        val root = part("PATH-ROOT")
        val rootBom = bom(root, line(part("PATH-CHILD"), "1"))
        val documentId = storedDocument("PATH-DOC")
        val documentRevision = get(scope, "/documents/$documentId")["item"].revisionId
        val ecoId = eco("ECO-PATH", ecoItem("PART", root.id, root.revisionId))
        val approvalId = submit(ecoId, scope.approver)
        scope.version = approve(approvalId, scope.approver).expect(200)["projectVersion"].asLong()
        val ecnId = get(scope, "/ecns")["items"].single()["id"].asText()

        fun urls(
            scopeId: String = scope.id, partId: String = root.id, partRevision: String = root.revisionId,
            bomId: String = rootBom.id, bomRevision: String = rootBom.revisionId,
            docId: String = documentId, docRevision: String = documentRevision,
            eco: String = ecoId, ecn: String = ecnId, approval: String = approvalId,
        ): List<String> {
            val base = "/pdm/scopes/$scopeId"
            return listOf(
                base, "$base/members", "$base/audit", "$base/parts", "$base/boms", "$base/documents", "$base/ecos", "$base/ecns",
                "$base/parts/$partId", "$base/parts/$partId/revisions", "$base/parts/$partId/where-used", "$base/boms?partId=$partId",
                "$base/parts/$partId?revisionId=$partRevision", "$base/parts/$partId/where-used?revisionId=$partRevision",
                "$base/boms/$bomId", "$base/boms/$bomId/tree", "$base/boms/$bomId/revisions",
                "$base/boms/$bomId?revisionId=$bomRevision", "$base/boms/$bomId/tree?revisionId=$bomRevision",
                "$base/boms/$bomId/diff?fromRevisionId=$bomRevision&toRevisionId=$bomRevision",
                "$base/documents/$docId", "$base/documents/$docId/revisions", "$base/documents/$docId?revisionId=$docRevision",
                "$base/ecos/$eco", "$base/ecns/$ecn", "/approvals/$approval",
            )
        }

        val canonical = urls()
        assertThat(canonical.filter { call("GET", it, scope.editor).status != 200 }).describedAs("정규 ID 조회 실패").isEmpty()
        val variants = listOf(
            urls(scopeId = upper(scope.id)), urls(partId = upper(root.id)), urls(partRevision = upper(root.revisionId)),
            urls(bomId = upper(rootBom.id)), urls(bomRevision = upper(rootBom.revisionId)), urls(docId = upper(documentId)),
            urls(docRevision = upper(documentRevision)), urls(eco = upper(ecoId)), urls(ecn = upper(ecnId)), urls(approval = upper(approvalId)),
        ).flatMap { it - canonical.toSet() }
        assertThat(variants).hasSizeGreaterThan(canonical.size)
        val accepted = variants.associateWith { call("GET", it, scope.editor).outcome() }.filterValues { it != "404 NOT_FOUND" }
        assertThat(accepted).describedAs("대문자 ID를 받아들인 조회").isEmpty()
        assertThat(approve(upper(approvalId), scope.approver).outcome()).isEqualTo("404 NOT_FOUND")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    // ---- PMS 데이터 경로 ----

    @Test
    fun mysqlPmsIdsMustBeCanonical() {
        val project = project()
        fun write(suffix: String, body: Any): String {
            val json = call("POST", project.path + suffix, project.owner, project.version, body).expect(201)
            project.version = json["projectVersion"].asLong()
            return json["result"]["id"].asText()
        }

        val ownerId = uid(project.owner)
        val gateId = call("GET", "${project.path}/gates", project.owner).expect(200)["items"][0]["id"].asText()
        fun task(sortNo: Int) = mapOf("title" to "작업", "sortNo" to sortNo, "startDate" to "2027-01-01", "endDate" to "2027-01-10")
        val predecessor = write("/tasks", task(1))
        val successor = write("/tasks", task(2) + mapOf("startDate" to "2027-02-01", "endDate" to "2027-02-10"))
        val edgeId = write("/dependencies", mapOf("predecessorId" to predecessor, "successorId" to successor))
        fun ticket(gate: String) = mapOf("kind" to "ISSUE", "title" to "이슈", "ownerId" to ownerId, "gateId" to gate, "severity" to "LOW", "blocking" to false)
        fun deliverable(gate: String) = mapOf("gateId" to gate, "title" to "산출물", "ownerId" to ownerId, "required" to true)
        val ticketId = write("/tickets", ticket(gateId))
        val deliverableId = write("/deliverables", deliverable(gateId))
        val file = mapOf("fileName" to "a.pdf", "sizeBytes" to 5, "sha256" to "a".repeat(64))
        val revisionId = write("/deliverables/$deliverableId/revisions", file)
        val before = project.version
        val approvers = mapOf("approverIds" to listOf(uid(project.approver)))

        fun send(method: String, path: String, body: Any? = null): String {
            val current = call("GET", project.path, project.owner).expect(200)["projectVersion"].asLong()
            return call(method, path, project.owner, if (method == "GET") null else current, body).outcome()
        }

        val upperProject = "/projects/${upper(project.id)}"
        val notFound = mapOf(
            "projectId 조회" to send("GET", upperProject),
            "projectId 멤버" to send("GET", "$upperProject/members"),
            "projectId WBS" to send("GET", "$upperProject/wbs"),
            "projectId 티켓" to send("GET", "$upperProject/tickets"),
            "projectId 산출물" to send("GET", "$upperProject/deliverables"),
            "projectId 수정" to send("PATCH", upperProject, mapOf("name" to "대문자")),
            "projectId 티켓 등록" to send("POST", "$upperProject/tickets", ticket(gateId)),
            "gateId 검사" to send("GET", "${project.path}/gates/${upper(gateId)}/check"),
            "gateId 상신" to send("POST", "${project.path}/gates/${upper(gateId)}/submit", approvers),
            "티켓 gateId" to send("POST", "${project.path}/tickets", ticket(upper(gateId))),
            "산출물 gateId" to send("POST", "${project.path}/deliverables", deliverable(upper(gateId))),
            "ticketId" to send("PATCH", "${project.path}/tickets/${upper(ticketId)}", mapOf("title" to "대문자")),
            "taskId" to send("PATCH", "${project.path}/tasks/${upper(predecessor)}", mapOf("title" to "대문자")),
            "dependencyId" to send("DELETE", "${project.path}/dependencies/${upper(edgeId)}"),
            "deliverableId 이력" to send("GET", "${project.path}/deliverables/${upper(deliverableId)}/revisions"),
            "deliverableId 수정" to send("PATCH", "${project.path}/deliverables/${upper(deliverableId)}", mapOf("title" to "대문자")),
            "revisionId 상신" to send("POST", "${project.path}/deliverables/$deliverableId/revisions/${upper(revisionId)}/submit", approvers),
        )
        val invalid = mapOf(
            "ownerId" to send("PATCH", "${project.path}/tickets/$ticketId", mapOf("ownerId" to upper(ownerId))),
            "assigneeId" to send("PATCH", "${project.path}/tasks/$predecessor", mapOf("assigneeId" to upper(ownerId))),
            "approverIds" to send("POST", "${project.path}/deliverables/$deliverableId/revisions/$revisionId/submit", mapOf("approverIds" to listOf(upper(uid(project.approver))))),
            "티켓 필터 gateId" to send("GET", "${project.path}/tickets?gateId=${upper(gateId)}"),
        )

        assertThat(notFound.filterValues { it != "404 NOT_FOUND" }).describedAs("404가 아닌 대문자 ID 요청").isEmpty()
        assertThat(invalid.filterValues { it != "400 INVALID_INPUT" }).describedAs("400이 아닌 대문자 ID 요청").isEmpty()
        assertThat(call("GET", project.path, project.owner).expect(200)["projectVersion"].asLong()).isEqualTo(before)
        assertThat(call("GET", "${project.path}/tickets?gateId=$gateId", project.owner).expect(200)["items"]).hasSize(1)
    }

    private class Project(val id: String, val owner: String, val otherPm: String, val approver: String, var version: Long) {
        val path get() = "/projects/$id"
    }

    private fun project(): Project {
        val (owner, otherPm, approver) = List(3) { login() }
        val created = call(
            "POST", "/projects", owner, null,
            mapOf(
                "code" to "npd-${shortId()}", "name" to "대소문자", "startDate" to "2027-01-01", "endDate" to "2027-12-31",
                "members" to listOf(otherPm to "PM", approver to "APPROVER").map { (login, role) -> mapOf("userId" to uid(login), "role" to role) },
            ),
        ).expect(201)
        return Project(created.id, owner, otherPm, approver, created["projectVersion"].asLong())
    }
}
