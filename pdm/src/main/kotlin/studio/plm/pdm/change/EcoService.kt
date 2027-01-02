package studio.plm.pdm.change

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.SubmitApprovalCommand
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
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
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.shared.PdmReleaseCoordinator
import studio.plm.pdm.shared.revisionIds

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
    private val evidence: EcoImpactEvidenceService,
) {
    @Transactional(readOnly = true)
    fun list(scopeId: String, actor: Actor): PdmItemsResponse<EcoView> {
        val scope = access.requireRead(scopeId, actor)
        val found = ecos.findAllByScopeIdOrderByNumberAsc(scopeId)
        return PdmItemsResponse(scope.version, views.ecoViews(scopeId, found, itemsOf(found.map { it.id })))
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
        val number = requireEcoNumber(input.number)
        val title = requireTitle(input.title)
        val reason = requireReason(input.reason)
        val eco = ecos.insertDraft(audit, scopeId, number, title, reason, actor)
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecoView(eco, emptyList()))
    }

    @Transactional
    fun put(scopeId: String, ecoId: String, actor: Actor, expected: Long, input: EcoPut): PdmWriteResponse<EcoView> {
        // 형식 오류를 던지는 시점은 그대로 두고, 형식이 맞는 본문만 버전보다 먼저 소속을 확인한다.
        val parsed = runCatching { Triple(requireTitle(input.title), requireReason(input.reason), parseItems(input.items)) }
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val eco = findEco(scopeId, ecoId)
            parsed.onSuccess { (_, _, targets) -> coordinator.requireTargetsInScope(scopeId, targets, TARGET_NOT_FOUND) }
            locked.requireDraftOwner(eco.ownerId, actor)
        }
        val (title, reason, releaseItems) = parsed.getOrThrow()
        requireDistinctTargets(releaseItems, "ECO 대상을 확인하세요.")
        val target = lockEco(scopeId, ecoId)
        coordinator.lock(scopeId, releaseItems)
        if (target.status != EcoStatus.DRAFT) throw PlmException.invalidTransition("ECO 초안일 때만 수정할 수 있습니다.")
        requireOwnedRevisions(releaseItems)
        val existing = itemsOf(target.id)
        val (before, after) = coordinator.auditStates(
            scopeId,
            ChangeContent(target.title, target.reason, views.toReleaseItems(existing)),
            ChangeContent(title, reason, releaseItems),
        )
        val replacement = releaseItems.mapIndexed { index, item ->
            PdmEcoItem(target.id, index + 1, item.entityType, item.entityId, item.fromRevisionId, item.toRevisionId)
        }
        items.deleteAll(existing)
        items.flush()
        items.saveAll(replacement)
        items.flush()
        target.title = title
        target.reason = reason
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.ECO, target.id), "PDM_ECO_PUT", before, after)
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
        requireNoSelfApproval(actor, input.approverIds)
        access.requireApprovers(scopeId, input.approverIds)
        val approval = engine.submit(
            SubmitApprovalCommand(
                subject = PdmRefs.ref(PdmRefs.ECO, eco.id),
                scope = PdmRefs.scope(scopeId),
                subjectTitle = eco.title,
                approverIds = input.approverIds,
                requester = actor,
            ),
        )
        val view = views.ecoView(eco, itemsOf(eco.id))
        // 범위의 BOM을 많이 읽으므로 뒤에 남는 질의가 가장 적은 곳에서 한다.
        evidence.record(eco, approval.id)
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), view)
    }

    @Transactional(readOnly = true)
    fun listEcns(scopeId: String, actor: Actor): PdmItemsResponse<EcnView> {
        val scope = access.requireRead(scopeId, actor)
        val found = ecns.findAllByScopeIdOrderByNumberAsc(scopeId)
        return PdmItemsResponse(scope.version, views.ecnViews(scopeId, found, itemsOf(found.map { it.ecoId })))
    }

    @Transactional(readOnly = true)
    fun getEcn(scopeId: String, ecnId: String, actor: Actor): PdmItemResponse<EcnView> {
        val scope = access.requireRead(scopeId, actor)
        val ecn = EntityIds.findCanonical(ecnId) { ecns.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("ECN을 찾을 수 없습니다.")
        val view = views.ecnViews(scopeId, listOf(ecn), itemsOf(ecn.ecoId)).singleOrNull()
            ?: throw PlmException.notFound("ECN을 찾을 수 없습니다.")
        return PdmItemResponse(scope.version, view)
    }

    internal fun itemsOf(ecoId: String): List<PdmEcoItem> = items.findAllByEcoIdOrderBySortNoAscIdAsc(ecoId)

    private fun itemsOf(ecoIds: List<String>): List<PdmEcoItem> =
        if (ecoIds.isEmpty()) emptyList() else items.findAllByEcoIdInOrderBySortNoAscIdAsc(ecoIds)

    private fun findEco(scopeId: String, ecoId: String): PdmEco =
        EntityIds.findCanonical(ecoId) { ecos.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")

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

    /** 대상을 잠근 뒤의 최종 재검사. 앞선 소속 확인과 같은 404로 판정한다. */
    private fun requireOwnedRevisions(releaseItems: List<ReleaseItem>) {
        val found = revisions.findAll(releaseItems.flatMap { it.revisionIds })
        releaseItems.forEach { item ->
            val owner = PdmRefs.ref(item.entityType, item.entityId)
            item.revisionIds.forEach { revisionId ->
                val revision = found[revisionId]
                if (revision == null || revision.ownerRef.withoutRevision() != owner) throw PlmException.notFound(TARGET_NOT_FOUND)
            }
        }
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
        const val MAX_TITLE_LENGTH = 255
        const val MAX_REASON_LENGTH = 1000
        const val TARGET_NOT_FOUND = "ECO 대상을 찾을 수 없습니다."
    }
}
