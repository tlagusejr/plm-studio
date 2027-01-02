package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import studio.plm.it.pdm.bom.BomTreeDepthFixture
import java.util.UUID

/** MBOM 원본 전환과 ECN 원본 이력의 필수 사례(docs/pdm/required-cases.json의 MBOM-05·06, ECN-01·02). */
@PdmIntegrationTest
class RequiredSourceSwitchHttpTest(@Autowired private val jdbc: JdbcTemplate) : BomTreeDepthFixture() {
    /** R의 EBOM A(X 9, Y 2)와 그것을 원본으로 발행한 MBOM. B는 X 10, Y 삭제, W 추가이고 아직 만들지 않았다. */
    private inner class Design {
        val root = part("R")
        val x = part("X")
        val y = part("Y")
        val w = part("W")
        val first = bom(root, line(x, quantity = "9", sortNo = 1), line(y, quantity = "2", sortNo = 2))
        val engineeringNotice = issue(
            *listOf(root, x, y, w).map { target(it, type = "PART") }.toTypedArray(), target(first),
        )
        val mbom = write(
            scope, "POST", "/boms/mbom", mapOf("sourceBomId" to first.id, "sourceRevisionId" to first.revisionId), status = 201,
        )
        val firstNotice = issue(target(mbom))

        fun draftSecond(): JsonNode {
            revise(first, root)
            val lines = listOf(
                line(x, quantity = "10", sortNo = 1) + ("lineKey" to first.key(0)),
                line(w, quantity = "4", sortNo = 3),
            )
            return write(scope, "PUT", "/boms/${first.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines))
        }

        fun releaseSecond(): JsonNode = draftSecond().also { issue(target(it, first)) }

        /** 행은 [previous]와 같고 개정만 새로운 발행본. */
        fun releaseSame(previous: JsonNode): JsonNode = revise(previous, root).also { issue(target(it, previous)) }

        fun body(source: JsonNode, next: JsonNode, acknowledge: Boolean, base: JsonNode = mbom): Map<String, Any> = mapOf(
            "mbomRevisionId" to base.revisionId,
            "sourceEbomRevisionId" to source.revisionId,
            "targetEbomRevisionId" to next.revisionId,
            "acknowledgeLostLinks" to acknowledge,
        )
    }

    @Test
    fun `MBOM-05 최신이 아닌 나중 발행본을 골라도 그 개정으로 전환하고 확인한 대응만 빼며 이전 개정은 그대로다`() {
        val made = Design()
        val second = made.releaseSecond()
        val latest = made.releaseSame(second)
        val before = stored(made.mbom)
        assertThat(get(scope, "/boms/${made.first.id}")["item"]["latestRevisionId"].asText()).isEqualTo(latest.revisionId)

        val query = "mbomRevisionId=${made.mbom.revisionId}&targetEbomRevisionId=${second.revisionId}"
        val diff = get(scope, "/boms/${made.mbom.id}/source-diff?$query")["item"]
        assertThat(diff["status"].asText()).isEqualTo("CHANGES")
        assertThat(diff["target"]["ebomRevisionId"].asText()).isEqualTo(second.revisionId)
        val entries = diff["entries"].associate { entry ->
            entry["sourceLineKey"].asText() to (entry["kinds"].map { it.asText() } to entry["lineKeys"].map { it.asText() })
        }
        assertThat(entries).isEqualTo(
            mapOf(
                made.first.key(0) to (listOf("QUANTITY_CHANGED") to listOf(made.mbom.key(0))),
                made.first.key(1) to (listOf("REMOVED") to listOf(made.mbom.key(1))),
                second.key(1) to (listOf("ADDED") to emptyList<String>()),
            ),
        )

        // write는 검토한 버전을 If-Match로 보내고 버전이 1만 오르는지 확인한다.
        val draft = write(scope, "POST", switchPath(made.mbom), made.body(made.first, second, true), status = 201)

        assertThat(draft.id).isEqualTo(made.mbom.id)
        assertThat(draft.revisionId).isNotEqualTo(made.mbom.revisionId)
        assertThat(draft["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(draft["source"]["ebomRevisionId"].asText()).isEqualTo(second.revisionId)
        assertThat(draft["rootPartRevisionId"]).isEqualTo(before["rootPartRevisionId"])
        // 제조 행의 수량과 행 자체는 원본을 따라 바뀌지 않는다.
        assertThat(draft["lines"]).isEqualTo(before["lines"])
        assertThat(links(draft)).containsExactly(made.mbom.key(0) to made.first.key(0))
        assertThat(draft["unmappedLineKeys"].map { it.asText() }).containsExactly(made.mbom.key(1))
        assertThat(draft["unmappedSourceLineKeys"].map { it.asText() }).containsExactly(second.key(1))

        val kept = stored(made.mbom)
        for (field in listOf("revision", "rootPartRevisionId", "lines", "source", "lineMappings")) {
            assertThat(kept[field]).describedAs(field).isEqualTo(before[field])
        }
        assertThat(links(kept)).hasSize(2)
        assertThat(switchAudits(made.mbom)).isEqualTo(1L)
    }

    @Test
    fun `MBOM-06 낡은 버전과 고정, 확인하지 않은 대응 제외, 잘못된 대상과 권한은 거절하고 아무것도 바꾸지 않는다`() {
        val made = Design()
        val second = made.releaseSecond()
        val draftTarget = revise(second, made.root)
        val otherRoot = part("OTHER")
        val other = bom(otherRoot)
        issue(target(otherRoot, type = "PART"), target(other))
        val valid = made.body(made.first, second, true)

        fun send(body: Any, login: String? = scope.editor, version: Long? = scope.version) =
            call("POST", scope.path + switchPath(made.mbom), login, version, body)
        fun refused(reply: PdmReply, code: String, field: String) {
            val error = reply.expect(400, "INVALID_INPUT")
            assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly(code to field)
        }

        unchanged(made.mbom) {
            send(valid, version = scope.version - 1).expect(409, "STALE_VERSION")
            refused(send(valid, version = null), "IF_MATCH_REQUIRED", "If-Match")
            send(valid, login = null).expect(401, "UNAUTHENTICATED")
            // 소유자가 아니면 MANAGER도 전환하지 못한다.
            listOf(scope.manager, scope.editor2, scope.approver, scope.viewer, scope.outsider).forEach {
                send(valid, login = it).expect(403, "FORBIDDEN")
            }
            // 화면이 검토한 원본이 저장된 고정과 다르다.
            send(made.body(second, second, true)).expect(409, "STALE_VERSION")
            refused(send(made.body(made.first, second, false)), "REQUIRED", "acknowledgeLostLinks")
            refused(send(made.body(made.first, made.first, true)), "OUT_OF_RANGE", "targetEbomRevisionId")
            refused(send(made.body(made.first, draftTarget, true)), "COMPONENT_NOT_RELEASED", "targetEbomRevisionId")
            refused(send(made.body(made.first, other, true)), "COMPONENT_MISMATCH", "targetEbomRevisionId")
            send(valid + ("targetEbomRevisionId" to UUID.randomUUID().toString())).expect(404, "NOT_FOUND")
        }
        assertThat(switchAudits(made.mbom)).isZero()

        // 같은 입력이 거절 뒤에도 그대로 유효하고, 성공한 뒤의 재전송은 새 버전으로 보내도 거절한다.
        write(scope, "POST", switchPath(made.mbom), valid, status = 201)
        unchanged(made.mbom) { send(valid).expect(409, "STALE_VERSION") }
        assertThat(switchAudits(made.mbom)).isEqualTo(1L)
    }

    @Test
    fun `ECN-01 전환한 MBOM은 지정한 결재자가 차례대로 승인해야 발행되고 ECN이 전후 원본을 보여 준다`() {
        val made = Design()
        val second = made.releaseSecond()
        val latest = made.releaseSame(second)
        val draft = write(scope, "POST", switchPath(made.mbom), made.body(made.first, second, true), status = 201)
        val notices = get(scope, "/ecns")["items"].map { it.id }

        val eco = order(target(draft, made.mbom))
        val approval = submit(eco, scope.approver, scope.approver2)
        fun state() = get(scope, "/boms/${draft.id}?revisionId=${draft.revisionId}")["item"]["revision"]["state"].asText()
        assertThat(state()).isEqualTo("IN_REVIEW")

        unchanged(made.mbom) {
            // 지정하지 않은 사람과 아직 차례가 아닌 결재자.
            listOf(scope.editor, scope.manager, scope.approver2).forEach { decide(approval, it).expect(403, "FORBIDDEN") }
            decide(approval, scope.approver, scope.version - 1).expect(409, "STALE_VERSION")
        }
        scope.version = decide(approval, scope.approver).expect(200)["projectVersion"].asLong()
        assertThat(state()).isEqualTo("IN_REVIEW")
        assertThat(get(scope, "/ecns")["items"].map { it.id }).containsExactlyInAnyOrderElementsOf(notices)

        scope.version = decide(approval, scope.approver2).expect(200)["projectVersion"].asLong()
        assertThat(state()).isEqualTo("RELEASED")
        val notice = get(scope, "/ecos/$eco")["item"]["ecnId"].asText()
        assertThat(get(scope, "/ecns")["items"].map { it.id }).containsExactlyInAnyOrderElementsOf(notices + notice)

        val row = history(notice).single()
        assertThat(row["mbomId"].asText()).isEqualTo(made.mbom.id)
        assertThat(row["firstRelease"].booleanValue()).isFalse()
        assertSide(row["before"], made.mbom, made.first)
        assertSide(row["after"], draft, second)
        // 더 새로운 발행본이 있어도 발행한 개정이 고정한 원본을 보여 준다.
        assertThat(row["after"]["source"]["ebomRevisionId"].asText()).isNotEqualTo(latest.revisionId)
    }

    @Test
    fun `ECN-02 이후 전환을 발행해도 앞선 통지의 원본 이력은 그대로이고 조회는 범위 권한을 지키며 아무것도 바꾸지 않는다`() {
        val made = Design()
        val second = made.releaseSecond()
        val third = made.releaseSame(second)
        val initial = history(made.firstNotice)
        assertThat(initial.single()["firstRelease"].booleanValue()).isTrue()
        assertThat(initial.single()["before"].isNull).isTrue()
        assertSide(initial.single()["after"], made.mbom, made.first)
        // EBOM과 품목만 발행한 통지에는 MBOM 원본 이력이 없다.
        assertThat(history(made.engineeringNotice)).isEmpty()

        val next = write(scope, "POST", switchPath(made.mbom), made.body(made.first, second, true), status = 201)
        val notice = issue(target(next, made.mbom))
        val issued = history(notice)
        val last = write(scope, "POST", switchPath(made.mbom), made.body(second, third, false, next), status = 201)
        // 작성 중인 전환은 통지에 나타나지 않는다.
        assertThat(history(notice)).isEqualTo(issued)
        val lastNotice = issue(target(last, next))

        assertSide(history(lastNotice).single()["before"], next, second)
        assertSide(history(lastNotice).single()["after"], last, third)
        val foreign = newScope()
        unchanged(made.mbom) {
            val captured = sql.capture {
                assertThat(history(made.firstNotice)).isEqualTo(initial)
                assertThat(history(notice)).isEqualTo(issued)
            }
            assertThat(captured.insertCount + captured.updateCount + captured.deleteCount).isZero()
            call("GET", scope.path + historyPath(notice), null).expect(401, "UNAUTHENTICATED")
            call("GET", scope.path + historyPath(notice), scope.outsider).expect(403, "FORBIDDEN")
            call("GET", foreign.path + historyPath(notice), foreign.viewer).expect(404, "NOT_FOUND")
            call("GET", scope.path + historyPath(UUID.randomUUID().toString()), scope.viewer).expect(404, "NOT_FOUND")
        }
    }

    private fun switchPath(mbom: JsonNode) = "/boms/${mbom.id}/source-revisions"

    private fun historyPath(notice: String) = "/ecns/$notice/source-history"

    private fun history(notice: String): JsonNode = get(scope, historyPath(notice))["items"]

    private fun stored(bom: JsonNode): JsonNode = get(scope, "/boms/${bom.id}?revisionId=${bom.revisionId}")["item"]

    private fun JsonNode.key(index: Int): String = this["lines"][index]["lineKey"].asText()

    private fun links(bom: JsonNode) = bom["lineMappings"].map { it["lineKey"].asText() to it["sourceLineKey"].asText() }

    private fun assertSide(side: JsonNode, mbom: JsonNode, ebom: JsonNode) {
        assertThat(side.revisionId).isEqualTo(mbom.revisionId)
        assertThat(side["source"]["ebomBomId"].asText()).isEqualTo(ebom.id)
        assertThat(side["source"]["ebomRevisionId"].asText()).isEqualTo(ebom.revisionId)
    }

    private fun switchAudits(mbom: JsonNode): Long? = jdbc.queryForObject(
        "select count(*) from core_audit_log where subject_id = ? and action = 'MBOM_SOURCE_REVISION_CREATED'",
        Long::class.java, mbom.id,
    )

    /** 개정, 행, 원본, 대응, ECO·ECN 수, 버전, 감사가 [block] 앞뒤로 같은지 본다. */
    private fun unchanged(mbom: JsonNode, block: () -> Unit) {
        val ids = "select id from pdm_bom_revision where bom_id = ?"
        fun snapshot() = listOf<Any?>(
            jdbc.queryForList("select * from core_revision where owner_id = ? order by id", mbom.id),
            jdbc.queryForList("select * from pdm_bom_revision where bom_id = ? order by id", mbom.id),
            jdbc.queryForList("select * from pdm_bom_line where bom_revision_id in ($ids) order by id", mbom.id),
            jdbc.queryForList("select * from pdm_mbom_source where mbom_revision_id in ($ids) order by mbom_revision_id", mbom.id),
            jdbc.queryForList(
                "select * from pdm_mbom_line_map where mbom_revision_id in ($ids) order by mbom_revision_id, mbom_line_key, ebom_line_key", mbom.id,
            ),
            get(scope, "/ecos")["items"].size(),
            get(scope, "/ecns")["items"].size(),
            jdbc.queryForList("select version from pdm_scope where id = ?", scope.id),
            get(scope, "/audit")["items"],
        )
        val before = snapshot()
        block()
        assertThat(snapshot()).isEqualTo(before)
    }

    private fun target(node: JsonNode, previous: JsonNode? = null, type: String = "BOM"): Map<String, String?> =
        mapOf("entityType" to type, "entityId" to node.id, "fromRevisionId" to previous?.revisionId, "toRevisionId" to node.revisionId)

    private fun revise(bom: JsonNode, root: JsonNode): JsonNode = write(
        scope, "POST", "/boms/${bom.id}/revisions",
        mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root.revisionId), status = 201,
    )

    private fun order(vararg targets: Map<String, String?>): String {
        val id = write(scope, "POST", "/ecos", mapOf("number" to UUID.randomUUID().toString(), "title" to "발행"), status = 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "발행", "items" to targets.toList()))
        return id
    }

    private fun submit(eco: String, vararg approvers: String): String =
        write(scope, "POST", "/ecos/$eco/submit", mapOf("approverIds" to approvers.map { uid(it) }))["lastApprovalId"].asText()

    private fun decide(approval: String, login: String, version: Long = scope.version): PdmReply =
        call("POST", "/approvals/$approval/approve", login, version, emptyMap<String, Any>())

    private fun issue(vararg targets: Map<String, String?>): String {
        val eco = order(*targets)
        scope.version = decide(submit(eco, scope.approver), scope.approver).expect(200)["projectVersion"].asLong()
        return get(scope, "/ecos/$eco")["item"]["ecnId"].asText()
    }
}
