package studio.plm.app.numbering

import com.fasterxml.jackson.databind.JsonNode
import org.springframework.beans.factory.ObjectProvider
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.numbering.NumberingService
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PdmAccess

data class IssuedNumber(val number: String)

/** 범위의 편집 역할이 다음 번호를 받는다. 멤버가 아닌 ADMIN은 받을 수 없다. PDM 데이터와 범위 버전은 바꾸지 않는다. */
@RestController
class NumberingController(private val numbering: NumberingService, private val access: ObjectProvider<PdmAccess>) {
    @PostMapping("/api/v1/numbering/next/{targetType}")
    fun next(actor: Actor, @PathVariable targetType: String, @RequestBody body: JsonNode): IssuedNumber {
        val target = parseTarget(targetType)
        val scopeId = body.text("scopeId")?.takeUnless { it.isBlank() }
            ?: throw PlmException.invalidInput(ViolationCode.REQUIRED, "scopeId", "PDM 범위를 지정하세요.")
        val role = access.getObject().requireRead(scopeId, actor).role
        if (role == null || !role.canEdit) throw PlmException.forbidden("이 PDM 범위에서 번호를 발급할 권한이 없습니다.")
        return IssuedNumber(numbering.issue(target, scopeId))
    }
}
