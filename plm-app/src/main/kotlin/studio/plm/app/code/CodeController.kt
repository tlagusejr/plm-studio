package studio.plm.app.code

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.code.CodeItemView
import studio.plm.core.code.CommonCodeService
import studio.plm.core.user.Actor
import studio.plm.pms.api.ItemsResponse

@RestController
class CodeController(private val codes: CommonCodeService) {
    @GetMapping("/api/v1/codes/{groupCode}")
    fun list(@PathVariable groupCode: String, actor: Actor): ItemsResponse<CodeItemView> =
        ItemsResponse(codes.activeItems(groupCode))
}
