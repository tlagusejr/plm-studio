package studio.plm.app.setting

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.setting.SystemSettingService

@RestController
class SystemSettingController(private val settings: SystemSettingService) {
    @GetMapping("/api/v1/settings/public")
    fun publicSettings() = settings.publicSettings()
}
