package studio.plm.app.numbering

import com.fasterxml.jackson.databind.JsonNode
import org.springframework.beans.factory.ObjectProvider
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.numbering.NumberingDatePattern
import studio.plm.core.numbering.NumberingRuleIdentity
import studio.plm.core.numbering.NumberingRuleInput
import studio.plm.core.numbering.NumberingRuleView
import studio.plm.core.numbering.NumberingService
import studio.plm.core.numbering.NumberingTarget
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PdmAccess

/**
 * ADMIN의 채번 규칙 관리. PDM 범위의 멤버인지는 묻지 않는다. 번호 발급은 [NumberingController]가 맡는다.
 *
 * PDM 없이 core만 띄우는 구성에서도 앱이 시작하도록 [PdmAccess]는 요청을 처리할 때 찾는다.
 */
@RestController
@RequestMapping("/api/v1/admin/numbering-rules")
class AdminNumberingController(private val numbering: NumberingService, private val access: ObjectProvider<PdmAccess>) {
    @GetMapping
    fun list(actor: Actor) = numbering.list(actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(actor: Actor, @RequestBody body: JsonNode): NumberingRuleView {
        requireAdmin(actor)
        val target = body.required("targetType", body.target())
        val scopeId = body.text("scopeId")
        val input = body.input()
        // 없는 범위는 404다. 활성 ADMIN은 멤버가 아니어도 통과한다.
        scopeId?.let { access.getObject().requireRead(it, actor) }
        return numbering.create(actor, target, scopeId, input)
    }

    @PutMapping("/{ruleId}")
    fun update(actor: Actor, @PathVariable ruleId: String, expected: ExpectedVersion, @RequestBody body: JsonNode): NumberingRuleView {
        requireAdmin(actor)
        val scope = if (body.has("scopeId")) NumberingRuleIdentity.SentScope(body.text("scopeId")) else null
        return numbering.update(actor, ruleId, expected.value, NumberingRuleIdentity(body.target(), scope), body.input())
    }

    /** 본문이나 범위에 대한 답을 주기 전에 확인한다. */
    private fun requireAdmin(actor: Actor) {
        if (!actor.isAdmin) throw PlmException.forbidden()
    }

    private fun JsonNode.input() = NumberingRuleInput(
        prefix = required("prefix", text("prefix")),
        datePattern = required("datePattern", text("datePattern"))
            .let { raw -> NumberingDatePattern.entries.find { it.name == raw } ?: invalidFormat("datePattern") },
        seqDigits = required("seqDigits", integer("seqDigits")).let { if (it in Int.MIN_VALUE..Int.MAX_VALUE) it.toInt() else outOfRange("seqDigits") },
        startValue = integer("startValue"),
        separator = required("separator", text("separator")),
        active = value("active")?.let { if (it.isBoolean) it.booleanValue() else invalidFormat("active") },
    )

    private fun JsonNode.target() = text("targetType")?.let(::parseTarget)

    private fun JsonNode.integer(field: String) = value(field)?.let {
        if (!it.isIntegralNumber) invalidFormat(field)
        if (!it.canConvertToLong()) outOfRange(field)
        it.longValue()
    }

    private fun <T : Any> JsonNode.required(field: String, value: T?): T =
        value ?: throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "필수 값입니다.")
}

internal fun parseTarget(raw: String): NumberingTarget = NumberingTarget.entries.find { it.name == raw } ?: invalidFormat("targetType")

/** 없거나 null이면 null이다. 객체가 아닌 본문도 값이 없는 것으로 본다. */
internal fun JsonNode.value(field: String): JsonNode? = get(field)?.takeUnless { it.isNull }

internal fun JsonNode.text(field: String): String? = value(field)?.let { if (it.isTextual) it.textValue() else invalidFormat(field) }

internal fun invalidFormat(field: String): Nothing =
    throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, "값의 형식이 올바르지 않습니다.")

private fun outOfRange(field: String): Nothing =
    throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, field, "값이 허용 범위를 벗어났습니다.")
