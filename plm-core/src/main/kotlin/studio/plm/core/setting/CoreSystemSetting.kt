package studio.plm.core.setting

import jakarta.persistence.AttributeOverride
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Table
import studio.plm.core.persistence.VersionedEntity

@Entity
@Table(name = "core_system_setting")
@AttributeOverride(name = "id", column = Column(name = "setting_key", length = 64, nullable = false, updatable = false))
class CoreSystemSetting(
    key: SystemSettingKey,
    value: String,
    @Column(name = "value_type", length = 24, nullable = false, updatable = false)
    val valueType: String,
    @Column(name = "is_public", nullable = false, updatable = false)
    val isPublic: Boolean,
    @Column(name = "description", length = 300, nullable = false, updatable = false)
    val description: String,
) : VersionedEntity(key.name) {
    @Column(name = "setting_value", length = 1000, nullable = false)
    var settingValue: String = value
        protected set

    fun changeValue(value: Any?) {
        settingValue = SystemSettingKey.valueOf(id).encode(value)
    }

    fun toView(): SystemSettingView {
        val key = SystemSettingKey.valueOf(id)
        val value = if (key == SystemSettingKey.UI_DEFAULT_PAGE_SIZE) settingValue.toInt() else settingValue
        return SystemSettingView(key, value, valueType, isPublic, description, checkNotNull(version))
    }
}

data class SystemSettingView(
    val key: SystemSettingKey,
    val value: Any,
    val valueType: String,
    val isPublic: Boolean,
    val description: String,
    val version: Long,
)
