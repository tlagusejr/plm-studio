package studio.plm.it.pdm

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

/** 설정하지 않은 기본 배포에서는 새 명령이 모두 닫혀 있고 응답이 그 상태를 알린다. */
@PdmIntegrationTest
class PdmPolicyDefaultsHttpTest : PdmFixture() {
    @Test
    fun `선택 정책은 기본으로 꺼져 있고 새 명령을 403으로 거절한다`() {
        val scope = newScope()
        val policies = get(scope)["policies"]
        listOf("documentFileRequired", "checkoutRecovery", "ecoCancellation").forEach { assertThat(policies[it].asBoolean()).describedAs(it).isFalse() }

        val document = write(scope, "POST", "/documents", mapOf("number" to "DOC-D", "title" to "도면"), scope.editor, 201)["id"].asText()
        val checkout = write(scope, "POST", "/documents/$document/checkout", null, scope.editor)["checkout"]
        val eco = write(scope, "POST", "/ecos", mapOf("number" to "ECO-D", "title" to "변경"), scope.editor, 201)["id"].asText()
        val before = get(scope, "/audit")

        call(
            "POST", "${scope.path}/documents/$document/recover-checkout", scope.manager, scope.version,
            mapOf(
                "holderId" to checkout["userId"].asText(), "baseRevisionId" to checkout["baseRevisionId"].asText(),
                "checkedOutAt" to checkout["checkedOutAt"].asText(), "reason" to "사유", "confirmNumber" to "DOC-D",
            ),
        ).expect(403, "FORBIDDEN")
        call("POST", "${scope.path}/ecos/$eco/cancel", scope.editor, scope.version, mapOf("reason" to "사유", "confirmNumber" to "ECO-D"))
            .expect(403, "FORBIDDEN")
        assertThat(get(scope, "/documents/$document")["item"]["checkout"]).isEqualTo(checkout)
        assertThat(get(scope, "/ecos/$eco")["item"]["status"].asText()).isEqualTo("DRAFT")
        assertThat(get(scope, "/audit")).isEqualTo(before)
    }
}
