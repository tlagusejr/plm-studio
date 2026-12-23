package studio.plm.pdm.change

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.SubmitApprovalCommand
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcnView
import studio.plm.pdm.api.EcoCreate
import studio.plm.pdm.api.EcoItemInput
import studio.plm.pdm.api.EcoPut
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.EcoSubmit
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmNumbers
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.shared.PdmReleaseCoordinator

/** ECO 초안·상신·조회와 ECN 읽기. 상신·결재는 범위 루트 → ECO → 대상 마스터·개정 순으로 잠근다. */
@Service
class EcoService(
    private val access: PdmAccess,
    private val ecos: PdmEcoRepository,
    private val items: PdmEcoItemRepository,
    private val ecns: PdmEcnRepository,
    private val revisions: RevisionService,
    private val coordinator: PdmReleaseCoordinator,
    private val engine: ApprovalEngine,
    private val audit: AuditLogService,
    private val views: EcoViews,
) {
    @Transactional(readOnly = true)
    fun list(scopeId: String, actor: Actor): PdmItemsResponse<EcoView> {
        val scope = access.requireRead(scopeId, actor)
        return PdmItemsResponse(
            scope.version,
            ecos.findAllByScopeIdOrderByNumberAsc(scopeId).map { views.ecoView(it, itemsOf(it.id)) },
        )
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, ecoId: String, actor: Actor): PdmItemResponse<EcoView> {
        val scope = access.requireRead(scopeId, actor)
        val eco = findEco(scopeId, ecoId)
        return PdmItemResponse(scope.version, views.ecoView(eco, itemsOf(eco.id)))
    }

    @Transactional
    fun create(scopeId: String, actor: Actor, expected: Long, input: EcoCreate): PdmWriteResponse<EcoView> {
        access.lockForWrite(scopeId, actor, expected) { it.requireEditor() }
        val number = requireNumber(input.number)
        val title = requireTitle(input.title)
        val reason = requireReason(input.reason)
        if (ecos.existsByScopeIdAndNumber(scopeId, number)) throw PlmException.duplicate("이미 사용 중인 ECO 번호입니다.")
        val eco = ecos.saveAndFlush(PdmEco(scopeId, number, title, reason, actor.userId))
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.ECO, eco.id), "PDM_ECO_CREATED", afterState = number)
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecoView(eco, emptyList()))
    }

    @Transactional
    fun put(scopeId: String, ecoId: String, actor: Actor, expected: Long, input: EcoPut): PdmWriteResponse<EcoView> {
        // 형식 오류를 던지는 시점은 그대로 두고, 형식이 맞는 본문만 버전보다 먼저 소속을 확인한다.
        val parsed = runCatching { Triple(requireTitle(input.title), requireReason(input.reason), parseItems(input.items)) }
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val eco = findEco(scopeId, ecoId)
            parsed.onSuccess { (_, _, targets) -> requireTargetsInScope(scopeId, targets) }
            locked.requireDraftOwner(eco.ownerId, actor)
        }
        val (title, reason, releaseItems) = parsed.getOrThrow()
        requireDistinctTargets(releaseItems)
        val target = lockEco(scopeId, ecoId)
        coordinator.lock(scopeId, releaseItems)
        if (target.status != EcoStatus.DRAFT) throw PlmException.invalidTransition("ECO 초안일 때만 수정할 수 있습니다.")
        requireOwnedRevisions(releaseItems)
        val existing = itemsOf(target.id)
        val replacement = releaseItems.mapIndexed { index, item ->
            PdmEcoItem(target.id, index + 1, item.entityType, item.entityId, item.fromRevisionId, item.toRevisionId)
        }
        items.deleteAll(existing)
        items.flush()
        items.saveAll(replacement)
        items.flush()
        val beforeTitle = target.title
        target.title = title
        target.reason = reason
        audit.record(
            actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.ECO, target.id), "PDM_ECO_PUT",
            beforeState = "items=${existing.size}", afterState = "items=${replacement.size}:$beforeTitle->$title",
        )
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecoView(target, replacement))
    }

    @Transactional
    fun submit(scopeId: String, ecoId: String, actor: Actor, expected: Long, input: EcoSubmit): PdmWriteResponse<EcoView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val eco = findEco(scopeId, ecoId)
            locked.requireDraftOwner(eco.ownerId, actor)
        }
        val eco = lockEco(scopeId, ecoId)
        val releaseItems = views.toReleaseItems(itemsOf(eco.id))
        coordinator.lock(scopeId, releaseItems)
        if (eco.status != EcoStatus.DRAFT) throw PlmException.invalidTransition("ECO 초안일 때만 상신할 수 있습니다.")
        coordinator.requireValid(scopeId, releaseItems, LifecycleState.IN_WORK)
        if (actor.userId in input.approverIds) {
            throw PlmException.invalidInput(ViolationCode.SELF_APPROVAL, "approverIds", "자신을 결재자로 지정할 수 없습니다.")
        }
        access.requireApprovers(scopeId, input.approverIds)
        engine.submit(
            SubmitApprovalCommand(
                subject = PdmRefs.ref(PdmRefs.ECO, eco.id),
                scope = PdmRefs.scope(scopeId),
                subjectTitle = eco.title,
                approverIds = input.approverIds,
                requester = actor,
            ),
        )
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecoView(eco, itemsOf(eco.id)))
    }

    @Transactional(readOnly = true)
    fun listEcns(scopeId: String, actor: Actor): PdmItemsResponse<EcnView> {
        val scope = access.requireRead(scopeId, actor)
        return PdmItemsResponse(
            scope.version,
            ecns.findAllByScopeIdOrderByNumberAsc(scopeId).map { ecn ->
                val eco = ecos.findById(ecn.ecoId).orElseThrow { PlmException.notFound("ECO를 찾을 수 없습니다.") }
                views.ecnView(ecn, eco, itemsOf(eco.id))
            },
        )
    }

    @Transactional(readOnly = true)
    fun getEcn(scopeId: String, ecnId: String, actor: Actor): PdmItemResponse<EcnView> {
        val scope = access.requireRead(scopeId, actor)
        val ecn = ecnId.takeIf(EntityIds::isCanonical)?.let { ecns.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("ECN을 찾을 수 없습니다.")
        val eco = ecos.findById(ecn.ecoId).orElseThrow { PlmException.notFound("ECO를 찾을 수 없습니다.") }
        return PdmItemResponse(scope.version, views.ecnView(ecn, eco, itemsOf(eco.id)))
    }

    internal fun itemsOf(ecoId: String): List<PdmEcoItem> = items.findAllByEcoIdOrderBySortNoAscIdAsc(ecoId)

    private fun findEco(scopeId: String, ecoId: String): PdmEco =
        ecoId.takeIf(EntityIds::isCanonical)?.let { ecos.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")

    private fun lockEco(scopeId: String, ecoId: String): PdmEco =
        ecos.findByIdAndScopeIdForUpdate(ecoId, scopeId) ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")

    private fun parseItems(inputs: List<EcoItemInput>): List<ReleaseItem> = inputs.mapIndexed { index, item ->
        if (item.entityType !in PdmRefs.RELEASABLE) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "items[$index].entityType", "릴리스할 수 없는 대상 유형입니다.")
        }
        if (item.entityId.isBlank() || item.toRevisionId.isBlank() || item.fromRevisionId?.isBlank() == true || item.entityId.length > 64) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "items[$index]", "대상 ID와 개정 ID를 확인하세요.")
        }
        ReleaseItem(item.entityType, item.entityId, item.fromRevisionId, item.toRevisionId)
    }

    /** 대상과 고정 개정이 없거나 다른 부모·다른 범위 소속이면 구분 없이 같은 404다. 잠그지 않고 유형별로 한 번에 읽는다. */
    private fun requireTargetsInScope(scopeId: String, releaseItems: List<ReleaseItem>) {
        val ids = releaseItems.flatMap { listOfNotNull(it.entityId, it.toRevisionId, it.fromRevisionId) }
        if (!ids.all(EntityIds::isCanonical)) throw targetNotFound()
        val described = coordinator.describe(scopeId, releaseItems)
        releaseItems.forEach { item ->
            listOfNotNull(item.toRevisionId, item.fromRevisionId).forEach { revisionId ->
                val info = described[revisionId]
                if (info?.entityType != item.entityType || info.entityId != item.entityId) throw targetNotFound()
            }
        }
    }

    private fun requireDistinctTargets(releaseItems: List<ReleaseItem>) {
        val seen = mutableSetOf<Pair<String, String>>()
        releaseItems.firstOrNull { !seen.add(it.entityType to it.entityId) }?.let { item ->
            throw PlmException.invalidInput(
                "ECO 대상을 확인하세요.",
                Violation(ViolationCode.DUPLICATE_VALUE, "같은 대상을 두 번 넣을 수 없습니다.", "items", item.entityId),
            )
        }
    }

    /** 대상을 잠근 뒤의 최종 재검사. 앞선 소속 확인과 같은 404로 판정한다. */
    private fun requireOwnedRevisions(releaseItems: List<ReleaseItem>) {
        val found = revisions.findAll(releaseItems.flatMap { listOfNotNull(it.fromRevisionId, it.toRevisionId) })
        releaseItems.forEach { item ->
            val owner = PdmRefs.ref(item.entityType, item.entityId)
            listOfNotNull(item.toRevisionId, item.fromRevisionId).forEach { revisionId ->
                val revision = found[revisionId]
                if (revision == null || revision.ownerRef.withoutRevision() != owner) throw targetNotFound()
            }
        }
    }

    private fun targetNotFound() = PlmException.notFound("ECO 대상을 찾을 수 없습니다.")

    private fun requireNumber(raw: String): String {
        val value = PdmNumbers.normalize(raw, "number")
        if (value.length > MAX_ECO_NUMBER_LENGTH) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "number", "ECO 번호는 ${MAX_ECO_NUMBER_LENGTH}자 이하입니다.")
        }
        return value
    }

    private fun requireTitle(raw: String): String {
        val value = raw.trim()
        if (value.isEmpty()) throw PlmException.invalidInput(ViolationCode.REQUIRED, "title", "제목을 입력하세요.")
        if (value.length > MAX_TITLE_LENGTH) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "title", "제목은 ${MAX_TITLE_LENGTH}자 이하입니다.")
        return value
    }

    private fun requireReason(raw: String?): String? {
        val value = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        if (value.length > MAX_REASON_LENGTH) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "reason", "사유는 ${MAX_REASON_LENGTH}자 이하입니다.")
        }
        return value
    }

    private companion object {
        const val MAX_ECO_NUMBER_LENGTH = 60
        const val MAX_TITLE_LENGTH = 255
        const val MAX_REASON_LENGTH = 1000
    }
}
