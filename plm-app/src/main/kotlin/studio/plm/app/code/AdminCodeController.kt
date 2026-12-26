package studio.plm.app.code

import com.fasterxml.jackson.core.JsonProcessingException
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.code.CommonCodeService
import studio.plm.core.code.GroupInput
import studio.plm.core.code.ItemInput
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pms.api.ItemsResponse

@RestController
@RequestMapping("/api/v1/admin/code-groups")
class AdminCodeController(private val codes: CommonCodeService, mapper: ObjectMapper) {
    private val json = mapper.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)

    @GetMapping
    fun groups(actor: Actor) = ItemsResponse(codes.listGroups(actor))

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun createGroup(actor: Actor, @RequestBody body: JsonNode) = codes.createGroup(actor, body.groupInput())

    @PutMapping("/{groupCode}")
    fun updateGroup(actor: Actor, @PathVariable groupCode: String, expected: ExpectedVersion, @RequestBody body: JsonNode) =
        codes.updateGroup(actor, groupCode, expected.value, body.groupInput())

    @GetMapping("/{groupCode}/items")
    fun items(actor: Actor, @PathVariable groupCode: String) = ItemsResponse(codes.listItems(actor, groupCode))

    @PostMapping("/{groupCode}/items")
    @ResponseStatus(HttpStatus.CREATED)
    fun createItem(actor: Actor, @PathVariable groupCode: String, @RequestBody body: JsonNode) =
        codes.createItem(actor, groupCode, body.itemInput())

    @PutMapping("/{groupCode}/items/{itemId}")
    fun updateItem(
        actor: Actor, @PathVariable groupCode: String, @PathVariable itemId: String,
        expected: ExpectedVersion, @RequestBody body: JsonNode,
    ) = codes.updateItem(actor, groupCode, itemId, expected.value, body.itemInput())

    private fun JsonNode.groupInput() = GroupInput(
        text("code", 64), name("nameKo"), name("nameEn"), text("description", 500), flag("systemLocked"), flag("active"),
    )

    private fun JsonNode.itemInput(): ItemInput {
        val sort = get("sortOrder")?.let {
            if (!it.isIntegralNumber || !it.canConvertToInt()) invalid("sortOrder")
            it.intValue()
        }
        val extra = text("extraJson", 2000)?.takeUnless { it.isBlank() }
        if (extra != null) {
            try {
                json.readTree(extra)
            } catch (_: JsonProcessingException) {
                invalid("extraJson")
            }
        }
        return ItemInput(text("code", 64), name("nameKo"), name("nameEn"), sort, extra, flag("active"))
    }

    private fun JsonNode.name(field: String) = text(field, 120)?.takeUnless { it.isBlank() }
        ?: throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "이름을 입력하세요.")

    private fun JsonNode.text(field: String, max: Int): String? {
        val value = get(field)?.takeUnless { it.isNull } ?: return null
        if (!value.isTextual) invalid(field)
        if (value.textValue().length > max) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, field, "${max}자 이내로 입력하세요.")
        return value.textValue()
    }

    private fun JsonNode.flag(field: String) = get(field)?.let {
        if (!it.isBoolean) invalid(field)
        it.booleanValue()
    }

    private fun invalid(field: String): Nothing =
        throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, "값의 형식이 올바르지 않습니다.")
}
