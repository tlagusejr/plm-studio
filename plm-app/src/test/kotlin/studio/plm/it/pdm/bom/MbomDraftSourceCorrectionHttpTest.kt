package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.TestPropertySource
import studio.plm.it.pdm.PdmIntegrationTest
import java.util.UUID

/** Opt-in source correction of an unreleased MBOM (docs/pdm/mbom-draft-source-correction.md). */
abstract class MbomDraftSourceCorrectionFixture : BomTreeDepthFixture() {
    @Autowired
    protected lateinit var jdbc: JdbcTemplate

    /** E1 is pinned by the draft M1. E2 is a later release that replaces the first row and keeps the second. */
    protected inner class Draft {
        val r = part("R")
        val x = part("X")
        val y = part("Y")
        val e1 = bom(r, line(x, sortNo = 1), line(y, sortNo = 2))
        val keys = e1["lines"].map { it["lineKey"].asText() }

        init {
            release(listOf(r, x, y).map { "PART" to it } + ("BOM" to e1))
        }

        val m1 = write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to e1.id, "sourceRevisionId" to e1.revisionId), scope.editor, 201)
        val e2 = write(scope, "POST", "/boms/${e1.id}/revisions", mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to r.revisionId), scope.editor, 201)
            .let { next ->
                write(scope, "PUT", "/boms/${next.id}", mapOf("rootPartRevisionId" to r.revisionId, "lines" to listOf(
                    line(y, sortNo = 1) + ("lineKey" to keys[0]), line(y, sortNo = 2) + ("lineKey" to keys[1]),
                )), scope.editor)
            }

        fun body(vararg changes: Pair<String, Any>): Map<String, Any> = mapOf(
            "mbomRevisionId" to m1.revisionId, "sourceEbomRevisionId" to e1.revisionId, "targetEbomRevisionId" to e2.revisionId,
            "acknowledgeLostLinks" to true, "acknowledgeCorrection" to true,
        ) + changes

        fun correct(body: Map<String, Any> = body(), login: String = scope.editor, version: Long = scope.version) =
            call("POST", "${scope.path}/boms/${m1.id}/draft-source-corrections", login, version, body)

        fun releaseTarget() = release(listOf("BOM" to e2), mapOf(e1.id to e1))
    }

    protected fun release(targets: List<Pair<String, JsonNode>>, previous: Map<String, JsonNode> = emptyMap()) {
        val items = targets.map { (type, target) ->
            mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to previous[target.id]?.revisionId, "toRevisionId" to target.revisionId)
        }
        val id = write(scope, "POST", "/ecos", mapOf("number" to "ECO-${UUID.randomUUID().toString().take(8)}", "title" to "Change"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "Change", "items" to items), scope.editor)
        val approval = write(scope, "POST", "/ecos/$id/submit", mapOf("approverIds" to listOf(uid(scope.approver))), scope.editor)["lastApprovalId"].asText()
        scope.version = call("POST", "/approvals/$approval/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)["projectVersion"].asLong()
    }

    protected fun assertUnchanged(attempt: () -> Unit) {
        val before = state()
        attempt()
        assertThat(state()).isEqualTo(before)
    }

    private fun state() = listOf(
        "core_revision" to "id", "pdm_bom_revision" to "id", "pdm_bom_line" to "id", "pdm_mbom_source" to "mbom_revision_id",
        "pdm_mbom_line_map" to "mbom_revision_id, mbom_line_key, ebom_line_key", "pdm_scope" to "id", "core_audit_log" to "id",
    ).map { (table, order) -> jdbc.queryForList("select * from $table order by $order").map { it.toString() } }
}

@PdmIntegrationTest
class MbomDraftSourceCorrectionDefaultHttpTest : MbomDraftSourceCorrectionFixture() {
    @Test
    fun isOffByDefaultAndKeepsPermissionAndVersionOrder() {
        val made = Draft()
        made.releaseTarget()
        val diff = get(scope, "/boms/${made.m1.id}/source-diff")["item"]
        assertThat(diff["draftCorrectionEnabled"].booleanValue()).isFalse()
        assertUnchanged {
            made.correct().expect(409, "INVALID_TRANSITION")
            made.correct(login = scope.viewer).expect(403)
            made.correct(version = scope.version - 1).expect(409, "STALE_VERSION")
            made.correct(made.body("targetEbomRevisionId" to UUID.randomUUID().toString())).expect(404)
        }
    }
}

@PdmIntegrationTest
@TestPropertySource(properties = ["plm.pdm.bom.draft-source-correction-enabled=true"])
class MbomDraftSourceCorrectionEnabledHttpTest : MbomDraftSourceCorrectionFixture() {
    @Test
    fun createsOneNewIterationAndLeavesTheOldPinUntouched() {
        val made = Draft()
        made.releaseTarget()
        assertThat(get(scope, "/boms/${made.m1.id}/source-diff")["item"]["draftCorrectionEnabled"].booleanValue()).isTrue()
        val before = scope.version
        val replies = race({ made.correct() }, { made.correct() }).sortedBy { it.status }
        val next = replies.first().expect(201)["result"]
        replies.last().expect(409, "STALE_VERSION")
        scope.version++

        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before + 1)
        assertThat(next["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(next["revision"]["revisionLabel"]).isEqualTo(made.m1["revision"]["revisionLabel"])
        assertThat(next["revision"]["iteration"].asInt()).isEqualTo(made.m1["revision"]["iteration"].asInt() + 1)
        assertThat(next["source"]["ebomRevisionId"].asText()).isEqualTo(made.e2.revisionId)
        assertThat(next["lines"]).isEqualTo(made.m1["lines"])
        assertThat(next["lineMappings"].map { it["sourceLineKey"].asText() }).containsExactly(made.keys[1])
        val old = get(scope, "/boms/${made.m1.id}?revisionId=${made.m1.revisionId}")["item"]
        listOf("source", "lines", "lineMappings").forEach { assertThat(old[it]).describedAs(it).isEqualTo(made.m1[it]) }
        assertThat(jdbc.queryForList(
            "select action from core_audit_log where subject_id = ? and action like 'MBOM_%SOURCE%'", String::class.java, made.m1.id,
        )).containsExactly("MBOM_DRAFT_SOURCE_CORRECTED")
    }

    @Test
    fun requiresEveryAcknowledgementIdentityAndAnEligibleLaterRelease() {
        val made = Draft()
        assertUnchanged { made.correct().expect(400, "INVALID_INPUT") }
        made.releaseTarget()
        assertUnchanged {
            listOf("acknowledgeCorrection", "acknowledgeLostLinks").forEach { field ->
                val error = made.correct(made.body(field to false)).expect(400, "INVALID_INPUT")
                assertThat(error["violations"].single()["field"].asText()).isEqualTo(field)
            }
            made.correct(login = scope.editor2).expect(403)
            made.correct(version = scope.version - 1).expect(409, "STALE_VERSION")
            made.correct(made.body("sourceEbomRevisionId" to made.e2.revisionId)).expect(409, "STALE_VERSION")
            made.correct(made.body("targetEbomRevisionId" to made.e1.revisionId)).expect(400)
        }
    }

    @Test
    fun rollsBackWhenTheNewLinksCannotBeStored() {
        val made = Draft()
        made.releaseTarget()
        jdbc.execute("alter table pdm_mbom_line_map add constraint ck_correction_reject check (ebom_revision_id <> '${made.e2.revisionId}')")
        try {
            assertUnchanged { assertThat(made.correct().status).isGreaterThanOrEqualTo(400) }
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop constraint ck_correction_reject")
        }
    }

    @Test
    fun keepsTheReleasedSwitchSeparate() {
        val made = Draft()
        made.releaseTarget()
        val switch = made.body() - "acknowledgeCorrection"
        val path = "${scope.path}/boms/${made.m1.id}/source-revisions"
        assertUnchanged { call("POST", path, scope.editor, scope.version, switch).expect(409, "INVALID_TRANSITION") }
        release(listOf("BOM" to made.m1))
        assertUnchanged { made.correct().expect(409, "INVALID_TRANSITION") }
        val next = call("POST", path, scope.editor, scope.version, switch).expect(201)["result"]
        assertThat(next["revision"]["revisionLabel"]).isNotEqualTo(made.m1["revision"]["revisionLabel"])
    }
}
