package studio.plm.core.setting

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.audit.AuditLogService
import studio.plm.core.cache.AfterCommitCacheEvictor
import studio.plm.core.cache.PlmCacheNames.SINGLETON_KEY
import studio.plm.core.cache.PlmCacheNames.SYSTEM_SETTINGS_ALL
import studio.plm.core.cache.PlmCacheNames.SYSTEM_SETTINGS_PUBLIC
import studio.plm.core.cache.PlmCacheProvider
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.user.Actor
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.requireAdmin

@Service
class SystemSettingService(
    private val settings: CoreSystemSettingRepository,
    private val users: CoreUserRepository,
    private val cache: PlmCacheProvider,
    private val evictor: AfterCommitCacheEvictor,
    private val audit: AuditLogService,
) {
    fun list(actor: Actor): List<SystemSettingView> {
        actor.requireAdmin()
        return read(SYSTEM_SETTINGS_ALL)
    }

    fun publicSettings(): Map<SystemSettingKey, Any> = read(SYSTEM_SETTINGS_PUBLIC).associate { it.key to it.value }

    private fun read(slot: String): List<SystemSettingView> {
        val load = { settings.snapshot().forSlot(slot) }
        if (insideWriteTransaction()) return load()
        return checkNotNull(cache.getOrLoad(slot, SINGLETON_KEY, load))
    }

    @Transactional
    fun update(actor: Actor, name: String, expectedVersion: Long, value: Any?): SystemSettingView {
        actor.requireAdmin()
        val key = SystemSettingKey.entries.find { it.name == name } ?: throw PlmException.notFound()
        val requester = users.findByIdForUpdate(actor.userId)
        if (requester == null || !requester.active || requester.systemRole != SystemRole.ADMIN) throw PlmException.forbidden()
        val setting = settings.findByIdForUpdate(key.name)?.takeIf { it.id == key.name } ?: throw PlmException.notFound()
        if (setting.version != expectedVersion) throw PlmException.staleVersion()
        val before = setting.settingValue
        setting.changeValue(value)
        if (setting.settingValue != before) {
            settings.flush()
            audit.record(
                actor.userId, SCOPE, ExternalArtifactRef(ModuleCodes.CORE, "SETTING", key.name),
                "SETTING_UPDATED", before, setting.settingValue,
            )
            evictor.evict(SYSTEM_SETTINGS_PUBLIC, SINGLETON_KEY)
            evictor.evict(SYSTEM_SETTINGS_ALL, SINGLETON_KEY)
        }
        return setting.toView()
    }

    companion object {
        val SCOPE = ScopeRef(ModuleCodes.CORE, "SETTING")
    }
}

internal fun insideWriteTransaction() = TransactionSynchronizationManager.isActualTransactionActive() &&
    !TransactionSynchronizationManager.isCurrentTransactionReadOnly()

// MySQL의 대소문자 비구분 비교에서도 등록한 키와 정확히 일치하는 행만 노출한다.
internal fun CoreSystemSettingRepository.snapshot(): List<SystemSettingView> {
    val rows = findAllById(SystemSettingKey.entries.map { it.name }).associateBy { it.id }
    return SystemSettingKey.entries.mapNotNull { rows[it.name]?.toView() }
}

internal fun List<SystemSettingView>.forSlot(slot: String): List<SystemSettingView> =
    java.util.List.copyOf(if (slot == SYSTEM_SETTINGS_PUBLIC) filter { it.isPublic } else this)
