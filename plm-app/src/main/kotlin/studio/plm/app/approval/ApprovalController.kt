package studio.plm.app.approval

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.approval.ApprovalBox
import studio.plm.core.approval.ApprovalCommandFacade
import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalQueryService
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pms.api.ApprovalResponse
import studio.plm.pms.api.ItemsResponse
import studio.plm.pms.api.ProjectWriteResponse

data class ApprovalDecisionRequest(val comment: String? = null)

/**
 * 모든 모듈이 함께 쓰는 결재함.
 *
 * 결정은 비트랜잭션 파사드를 거쳐 scope 모듈의 핸들러로 간다. 여기에 @Transactional이나 유형별 분기를 넣지 않는다.
 */
@RestController
@RequestMapping("/api/v1/approvals")
class ApprovalController(private val queries: ApprovalQueryService, private val commands: ApprovalCommandFacade) {

    @GetMapping
    fun list(@RequestParam(defaultValue = "mine") box: String, actor: Actor): ItemsResponse<ApprovalResponse> {
        val selected = when (box) {
            "mine" -> ApprovalBox.MINE
            "sent" -> ApprovalBox.SENT
            else -> throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "box", "box는 mine 또는 sent입니다.")
        }
        return ItemsResponse(queries.list(selected, actor).map { ApprovalResponse.of(it.approval, it.scopeVersion) })
    }

    @GetMapping("/{id}")
    fun detail(@PathVariable id: String, actor: Actor): ApprovalResponse =
        queries.get(id, actor).let { ApprovalResponse.of(it.approval, it.scopeVersion) }

    @PostMapping("/{id}/approve")
    fun approve(@PathVariable id: String, expected: ExpectedVersion, @RequestBody(required = false) body: ApprovalDecisionRequest?, actor: Actor) =
        decide(id, ApprovalDecision.APPROVE, expected, body, actor)

    @PostMapping("/{id}/reject")
    fun reject(@PathVariable id: String, expected: ExpectedVersion, @RequestBody(required = false) body: ApprovalDecisionRequest?, actor: Actor) =
        decide(id, ApprovalDecision.REJECT, expected, body, actor)

    @PostMapping("/{id}/withdraw")
    fun withdraw(@PathVariable id: String, expected: ExpectedVersion, @RequestBody(required = false) body: ApprovalDecisionRequest?, actor: Actor) =
        decide(id, ApprovalDecision.WITHDRAW, expected, body, actor)

    private fun decide(
        id: String,
        decision: ApprovalDecision,
        expected: ExpectedVersion,
        body: ApprovalDecisionRequest?,
        actor: Actor,
    ): ProjectWriteResponse<ApprovalResponse> {
        val result = commands.decide(id, decision, body?.comment, actor, expected.value)
        return ProjectWriteResponse(result.scope.id, result.scopeVersion, ApprovalResponse.of(result.approval, result.scopeVersion))
    }
}
