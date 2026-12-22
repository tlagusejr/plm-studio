package studio.plm.it.pdm

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.pdm.api.PdmRole

/** 실제 ECO와 문서로 공통 결재 진입점의 회수 권한을 확인한다. 멤버 변경 방어와 독립적으로 이미 강등된 상태를 만든다. */
@PdmIntegrationTest
class PdmApprovalWithdrawHttpTest : PdmFixture() {
    @Autowired
    lateinit var jdbc: JdbcTemplate

    @Test
    fun `VIEWER로 강등된 상신자의 회수는 403이고 ECO와 결재, 문서, 감사, 버전이 그대로다`() {
        val scope = newScope()
        val document = write(scope, "POST", "/documents", mapOf("number" to "DOC-W1", "title" to "사양서"), status = 201)
        val documentId = document["id"].asText()
        val ecoId = write(scope, "POST", "/ecos", mapOf("number" to "ECO-W1", "title" to "변경", "reason" to "사유"), status = 201)["id"].asText()
        val item = mapOf("entityType" to "DOCUMENT", "entityId" to documentId, "toRevisionId" to document["latestRevisionId"].asText())
        write(scope, "PUT", "/ecos/$ecoId", mapOf("title" to "변경", "reason" to "사유", "items" to listOf(item)))
        val approvalId = write(scope, "POST", "/ecos/$ecoId/submit", mapOf("approverIds" to listOf(uid(scope.approver), uid(scope.approver2))))["lastApprovalId"].asText()
        val approved = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = approved["projectVersion"].asLong()

        fun setRole(role: PdmRole) =
            assertThat(jdbc.update("update pdm_scope_member set member_role = ? where scope_id = ? and user_id = ?", role.name, scope.id, uid(scope.editor))).isEqualTo(1)

        fun snapshot() = listOf(
            get(scope)["scopeVersion"], get(scope, "/ecos/$ecoId"), get(scope, "/documents/$documentId"), get(scope, "/audit"),
            call("GET", "/approvals/$approvalId", scope.manager).expect(200),
        )

        setRole(PdmRole.VIEWER)
        val before = snapshot()
        listOf(scope.version, scope.version - 1).forEach { version ->
            call("POST", "/approvals/$approvalId/withdraw", scope.editor, version, emptyMap<String, Any>()).expect(403, "FORBIDDEN")
            assertThat(snapshot()).isEqualTo(before)
        }

        // 편집 권한을 되찾으면 같은 상신자가 같은 결재를 정상 회수한다.
        setRole(PdmRole.EDITOR)
        call("POST", "/approvals/$approvalId/withdraw", scope.editor, scope.version, emptyMap<String, Any>()).expect(200)
        assertThat(get(scope, "/ecos/$ecoId")["item"]["status"].asText()).isEqualTo("DRAFT")
        assertThat(get(scope, "/documents/$documentId")["item"]["revision"]["state"].asText()).isEqualTo("IN_WORK")
    }
}
