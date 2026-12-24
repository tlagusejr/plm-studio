package studio.plm.it.project

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import studio.plm.core.user.SystemRole
import java.util.UUID

/** 프로젝트와 PDM 범위를 함께 만들고 실제 ECO로 품목·BOM을 발행하는 도구. [pm]은 기본 범위의 EDITOR다. */
abstract class GatePdmTargetFixture : ProjectFixture() {

    /** PDM 범위. [manager]는 프로젝트와 관계없는 사람이고 [approver]가 ECO를 승인한다. */
    inner class PdmScopeHandle(val id: String, val manager: String, val approver: String) {
        val path = "/pdm/scopes/$id"
        val version: Long get() = jdbc.queryForObject("select version from pdm_scope where id=?", Long::class.java, id)!!

        fun write(method: String, suffix: String, body: Any?, login: String = manager, status: Int = 200): JsonNode =
            call(method, path + suffix, login, version, body).expect(status)["result"]

        fun member(login: String, role: String?) =
            if (role == null) write("DELETE", "/members/${uid(login)}", null) else write("PUT", "/members/${uid(login)}", mapOf("role" to role))

        fun part(number: String = "P-" + UUID.randomUUID().toString().take(8)): Item =
            write("POST", "/parts", mapOf("number" to number, "name" to "품목 $number", "unit" to "EA"), status = 201).toItem("PART")

        /** 자품목 하나를 담은 EBOM. */
        fun bom(root: Item, child: Item): Item {
            val created = write("POST", "/boms", mapOf("rootPartId" to root.id, "rootPartRevisionId" to root.revisionId), status = 201)
            val line = mapOf("sortNo" to 1, "childPartId" to child.id, "childPartRevisionId" to child.revisionId, "quantity" to "1", "unit" to "EA")
            return write("PUT", "/boms/${created["id"].asText()}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to listOf(line))).toItem("BOM")
        }

        /** 새 초안 개정. */
        fun revise(item: Item): Item {
            if (item.type == "BOM") {
                val root = get("$path/boms/${item.id}", manager)["item"]["rootPartRevisionId"].asText()
                val created = write("POST", "/boms/${item.id}/revisions", mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to root), status = 201)
                return created.toItem("BOM")
            }
            return item.copy(revisionId = write("POST", "/parts/${item.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)["latestRevisionId"].asText())
        }

        /** ECO를 만들어 상신하고 결재 ID를 돌려준다. [from]은 대상 ID → 변경 전 개정이다. */
        fun submitEco(vararg items: Item, from: Map<String, String> = emptyMap()): String {
            val number = "E-" + UUID.randomUUID().toString().take(8)
            val eco = write("POST", "/ecos", mapOf("number" to number, "title" to "발행"), status = 201)["id"].asText()
            val body = items.map { mapOf("entityType" to it.type, "entityId" to it.id, "fromRevisionId" to from[it.id], "toRevisionId" to it.revisionId) }
            write("PUT", "/ecos/$eco", mapOf("title" to "발행", "items" to body))
            return write("POST", "/ecos/$eco/submit", mapOf("approverIds" to listOf(uid(approver))))["lastApprovalId"].asText()
        }

        fun approveEco(approvalId: String): Reply = call("POST", "/approvals/$approvalId/approve", approver, version, emptyMap<String, Any>())

        fun release(vararg items: Item, from: Map<String, String> = emptyMap()) {
            approveEco(submitEco(*items, from = from)).expect(200)
        }

        fun releasedPart(): Item = part().also { release(it) }

        /** 새 개정을 만들어 발행한다. */
        fun rerelease(item: Item): Item = revise(item).also { release(it, from = mapOf(item.id to item.revisionId)) }

        private fun JsonNode.toItem(type: String) = Item(type, this["id"].asText(), this["revision"]["revisionId"].asText())
    }

    data class Item(val type: String, val id: String, val revisionId: String) {
        val body get() = mapOf("entityType" to type, "entityId" to id, "revisionId" to revisionId)
    }

    lateinit var pdm: PdmScopeHandle
    val targetsPath get() = "$path/gates/$gate/pdm-targets"

    @BeforeEach
    fun preparePdm() {
        pdm = newPdmScope()
        pdm.member(pm, "EDITOR")
    }

    fun login(role: SystemRole = SystemRole.USER): String = users.create(UUID.randomUUID().toString(), "사용자", role).login

    fun newPdmScope(): PdmScopeHandle {
        val manager = login()
        val approver = login()
        val created = call("POST", "/pdm/scopes", manager, null, mapOf("code" to "s-${UUID.randomUUID().toString().take(8)}", "name" to "범위")).expect(201)
        return PdmScopeHandle(created["id"].asText(), manager, approver).also { it.member(approver, "APPROVER") }
    }

    fun assign(item: Item, login: String = pm): JsonNode = write(targetsPath, item.body, login = login)

    fun tryAssign(item: Item, login: String = pm, v: Long = version): Reply = call("POST", targetsPath, login, v, item.body)

    fun targets(login: String = pm): JsonNode = get(targetsPath, login)

    fun evidenceOf(requestId: String): List<Map<String, Any?>> =
        jdbc.queryForList("select target_type, target_id, revision_id, pdm_scope_id from pms_gate_pdm_evidence where request_id=? order by target_type, target_id", requestId)

    /** 실패한 요청이 프로젝트와 감사에 아무것도 남기지 않았는지 확인한다. */
    fun <T> unchanged(block: () -> T): T {
        fun state() = listOf(
            get(path), get("$path/audit"), get("/approvals"),
            // 위반 사유는 PDM 발행만으로도 바뀌는 참고 값이라 보지 않는다.
            get("$path/gates")["items"].map { listOf(it["status"], it["activeRequestId"], it["passedAt"], it["baselineId"]) },
            jdbc.queryForObject("select count(*) from pms_gate_pdm_target t join pms_gate g on g.id=t.gate_id where g.project_id=?", Long::class.java, id),
            jdbc.queryForObject("select count(*) from core_approval_request where scope_id=?", Long::class.java, id),
        )
        val before = state()
        return block().also { assertThat(state()).isEqualTo(before) }
    }
}
