package studio.plm.core.code

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.audit.AuditLogService
import studio.plm.core.cache.AfterCommitCacheEvictor
import studio.plm.core.cache.PlmCacheNames.COMMON_CODE_BY_GROUP
import studio.plm.core.cache.PlmCacheProvider
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.requireAdmin

data class CodeGroupView(
    val code: String, val nameKo: String, val nameEn: String, val description: String?,
    val systemLocked: Boolean, val active: Boolean, val version: Long,
)

data class CodeItemView(
    val id: String, val groupCode: String, val code: String, val nameKo: String, val nameEn: String,
    val sortOrder: Int, val extraJson: String?, val active: Boolean, val version: Long,
)

data class GroupInput(
    val code: String?, val nameKo: String, val nameEn: String, val description: String?,
    val systemLocked: Boolean?, val active: Boolean?,
)

data class ItemInput(
    val code: String?, val nameKo: String, val nameEn: String, val sortOrder: Int?,
    val extraJson: String?, val active: Boolean?,
)

private fun CoreCodeGroup.view() = CodeGroupView(code, nameKo, nameEn, description, systemLocked, active, checkNotNull(version))
internal fun CoreCodeItem.view() = CodeItemView(id, groupCode, code, nameKo, nameEn, sortOrder, extraJson, active, checkNotNull(version))

@Service
class CommonCodeService(
    private val groups: CoreCodeGroupRepository,
    private val items: CoreCodeItemRepository,
    private val users: CoreUserRepository,
    private val cache: PlmCacheProvider,
    private val evictor: AfterCommitCacheEvictor,
    private val audit: AuditLogService,
) {
    fun activeItems(groupCode: String): List<CodeItemView> {
        val key = keyOf(groupCode)
        val load = {
            if (groups.findById(key).orElse(null)?.active != true) null
            else java.util.List.copyOf(items.findAllByGroupCodeAndActiveTrueOrderBySortOrderAscCodeAsc(key).map { it.view() })
        }
        // 바깥 트랜잭션의 미커밋 값이나 기존 스냅샷을 캐시에 넣지 않는다.
        val result = if (TransactionSynchronizationManager.isActualTransactionActive()) load()
        else cache.getOrLoad(COMMON_CODE_BY_GROUP, key, load)
        return result ?: throw PlmException.notFound()
    }

    @Transactional(readOnly = true)
    fun listGroups(actor: Actor): List<CodeGroupView> {
        actor.requireAdmin()
        return groups.findAllByOrderByCode().map { it.view() }
    }

    @Transactional(readOnly = true)
    fun listItems(actor: Actor, groupCode: String): List<CodeItemView> {
        actor.requireAdmin()
        return items.findAllByGroupCodeOrderBySortOrderAscCodeAsc(group(groupCode).code).map { it.view() }
    }

    @Transactional
    fun createGroup(actor: Actor, input: GroupInput): CodeGroupView {
        checkWriter(actor)
        val code = newCode(input.code)
        if (input.systemLocked == true) throw PlmException.invalidTransition("시스템 잠금은 직접 지정할 수 없습니다.")
        val group = CoreCodeGroup(code, input.nameKo.trim(), input.nameEn.trim(), input.description, input.active ?: true)
        val saved = groups.saveAndFlush(group).view()
        record(actor, code, "CODE_GROUP", code, "CREATED", null, saved.summary())
        return saved
    }

    @Transactional
    fun updateGroup(actor: Actor, groupCode: String, version: Long, input: GroupInput): CodeGroupView {
        checkWriter(actor)
        val group = group(groupCode)
        if (group.version != version) throw PlmException.staleVersion()
        if (input.code != null && newCode(input.code) != group.code) {
            throw PlmException.invalidInput(ViolationCode.DERIVED_FIELD_READ_ONLY, "code", "그룹 코드는 변경할 수 없습니다.")
        }
        if (input.systemLocked != null && input.systemLocked != group.systemLocked) {
            throw PlmException.invalidTransition("시스템 잠금은 변경할 수 없습니다.")
        }
        val before = group.view()
        group.update(input.nameKo.trim(), input.nameEn.trim(), input.description, input.active ?: group.active)
        groups.flush()
        val saved = group.view()
        if (before != saved) {
            record(actor, group.code, "CODE_GROUP", group.code, action(before.active, saved.active), before.summary(), saved.summary())
        }
        return saved
    }

    @Transactional
    fun createItem(actor: Actor, groupCode: String, input: ItemInput): CodeItemView {
        checkWriter(actor)
        val key = group(groupCode).code
        val item = CoreCodeItem(
            key, newCode(input.code), input.nameKo.trim(), input.nameEn.trim(),
            input.sortOrder ?: 0, input.extraJson, input.active ?: true,
        )
        val saved = items.saveAndFlush(item).view()
        record(actor, key, "CODE_ITEM", item.id, "CREATED", null, saved.summary())
        return saved
    }

    @Transactional
    fun updateItem(actor: Actor, groupCode: String, itemId: String, version: Long, input: ItemInput): CodeItemView {
        checkWriter(actor)
        val key = keyOf(groupCode)
        val item = EntityIds.findCanonical(itemId) { items.findById(it).orElse(null) }
            ?.takeIf { it.groupCode == key } ?: throw PlmException.notFound()
        if (item.version != version) throw PlmException.staleVersion()
        val before = item.view()
        item.update(
            input.code?.let(::newCode) ?: item.code, input.nameKo.trim(), input.nameEn.trim(),
            input.sortOrder ?: item.sortOrder, input.extraJson, input.active ?: item.active,
        )
        items.flush()
        val saved = item.view()
        if (before != saved) {
            record(actor, key, "CODE_ITEM", item.id, action(before.active, saved.active), before.summary(), saved.summary())
        }
        return saved
    }

    private fun checkWriter(actor: Actor) {
        actor.requireAdmin()
        val user = users.findByIdForUpdate(actor.userId)
        if (user == null || !user.active || user.systemRole != SystemRole.ADMIN) throw PlmException.forbidden()
    }

    private fun group(code: String) = groups.findById(keyOf(code)).orElseThrow { PlmException.notFound() }

    private fun action(before: Boolean, after: Boolean) = when {
        before == after -> "UPDATED"
        after -> "REACTIVATED"
        else -> "DEACTIVATED"
    }

    private fun CodeGroupView.summary() = "$code, active=$active, v$version"
    private fun CodeItemView.summary() = "$groupCode/$code, sort=$sortOrder, active=$active, v$version"

    private fun record(actor: Actor, key: String, type: String, id: String, action: String, before: String?, after: String) {
        audit.record(actor.userId, SCOPE, ExternalArtifactRef(ModuleCodes.CORE, type, id), "${type}_$action", before, after)
        evictor.evict(COMMON_CODE_BY_GROUP, key)
    }

    companion object {
        val SCOPE = ScopeRef(ModuleCodes.CORE, "CODE")
        private val CODE = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,63}")

        private fun normalize(raw: String?) = raw?.trim()?.takeIf(CODE::matches)?.uppercase()
        private fun keyOf(raw: String) = normalize(raw) ?: throw PlmException.notFound()
        private fun newCode(raw: String?) = normalize(raw)
            ?: throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "code", "코드는 영문·숫자로 시작하는 영문·숫자·._- 1~64자입니다.")
    }
}
