package studio.plm.app.setting

import com.fasterxml.jackson.databind.JsonNode
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.setting.SystemSettingService
import studio.plm.core.setting.SystemSettingView
import studio.plm.core.user.Actor
import studio.plm.pms.api.ItemsResponse

@RestController
@RequestMapping("/api/v1/admin/settings")
class AdminSettingController(private val settings: SystemSettingService) {
    @GetMapping
    fun list(actor: Actor) = ItemsResponse(settings.list(actor))

    @PutMapping("/{key}")
    fun update(
        actor: Actor,
        @PathVariable key: String,
        expected: ExpectedVersion,
        @RequestBody body: JsonNode,
    ): SystemSettingView {
        if (!body.isObject || body.size() != 1 || !body.hasNonNull("value")) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "value", "변경할 설정값 하나만 입력하세요.")
        }
        val value = body["value"]
        return settings.update(actor, key, expected.value, if (value.isInt) value.intValue() else value.textValue())
    }
}
