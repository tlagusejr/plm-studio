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
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.EcrCreate
import studio.plm.pdm.api.EcrEcoCreate
import studio.plm.pdm.api.EcrItemInput
import studio.plm.pdm.api.EcrPut
import studio.plm.pdm.api.EcrStatus
import studio.plm.pdm.api.EcrSubmit
import studio.plm.pdm.api.EcrView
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

/**
 * ECR(변경 요청) 초안·상신·조회와 승인된 ECR의 ECO 생성.
 *
 * 잠금 순서는 범위 루트 → ECR → 결재 요청·단계다. 대상은 발행되어 바뀌지 않는 개정이므로 잠그거나 전이하지 않는다.
 */
@Service
class EcrService(
    private val access: PdmAccess,
    private val ecrs: PdmEcrRepository,
    private val items: PdmEcrItemRepository,
    private val ecos: PdmEcoRepository,
    private val revisions: RevisionService,
    private val coordinator: PdmReleaseCoordinator,
    private val engine: ApprovalEngine,
    private val audit: AuditLogService,
    private val views: EcrViews,
    private val ecoViews: EcoViews,
) {
    @Transactional(readOnly = true)
    fun list(scopeId: String, actor: Actor): PdmItemsResponse<EcrView> {
        val scope = access.requireRead(scopeId, actor)
        val found = ecrs.findAllByScopeIdOrderByNumberAsc(scopeId)
        val targets = if (found.isEmpty()) emptyList() else items.findAllByEcrIdInOrderBySortNoAscIdAsc(found.map { it.id })
        return PdmItemsResponse(scope.version, views.ecrViews(scopeId, found, targets))
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, ecrId: String, actor: Actor): PdmItemResponse<EcrView> {
        val scope = access.requireRead(scopeId, actor)
        val ecr = findEcr(scopeId, ecrId)
        return PdmItemResponse(scope.version, views.ecrView(ecr, itemsOf(ecr.id)))
    }

    @Transactional
    fun create(scopeId: String, actor: Actor, expected: Long, input: EcrCreate): PdmWriteResponse<EcrView> {
        access.lockForWrite(scopeId, actor, expected) { it.requireEditor() }
        val number = PdmNumbers.normalize(input.number, "number")
        val title = requireText(input.title, "title", "제목", MAX_TITLE_LENGTH)
        val reason = requireText(input.reason, "reason", "사유", MAX_REASON_LENGTH)
        if (ecrs.existsByScopeIdAndNumber(scopeId, number)) throw PlmException.duplicate("이미 사용 중인 ECR 번호입니다.")
        val ecr = ecrs.saveAndFlush(PdmEcr(scopeId, number, title, reason, actor.userId))
        audit.record(actor.userId, PdmRefs.scope(scopeId), ref(ecr), "PDM_ECR_CREATED", afterState = number)
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecrView(ecr, emptyList()))
    }

    @Transactional
    fun put(scopeId: String, ecrId: String, actor: Actor, expected: Long, input: EcrPut): PdmWriteResponse<EcrView> {
        // ECO 저장과 같은 순서다. 형식이 맞는 본문만 버전보다 먼저 소속을 확인한다.
        val parsed = runCatching {
            Triple(
                requireText(input.title, "title", "제목", MAX_TITLE_LENGTH),
                requireText(input.reason, "reason", "사유", MAX_REASON_LENGTH),
                parseItems(input.items),
            )
        }
        access.lockForWrite(scopeId, actor, expected) { locked ->
            val ecr = findEcr(scopeId, ecrId)
            parsed.onSuccess { (_, _, targets) -> requireTargetsInScope(scopeId, targets) }
            locked.requireDraftOwner(ecr.ownerId, actor)
        }
        val (title, reason, targets) = parsed.getOrThrow()
        requireDistinctTargets(targets)
        val ecr = lockEcr(scopeId, ecrId)
        if (ecr.status != EcrStatus.DRAFT) throw PlmException.invalidTransition("ECR 초안일 때만 수정할 수 있습니다.")
        requireReleased(targets)
        val existing = itemsOf(ecr.id)
        val replacement = targets.mapIndexed { index, item ->
            PdmEcrItem(ecr.id, index + 1, item.entityType, item.entityId, item.toRevisionId)
        }
        items.deleteAll(existing)
        items.flush()
        items.saveAll(replacement)
        items.flush()
        val beforeTitle = ecr.title
        ecr.title = title
        ecr.reason = reason
        audit.record(
            actor.userId, PdmRefs.scope(scopeId), ref(ecr), "PDM_ECR_PUT",
            beforeState = "items=${existing.size}", afterState = "items=${replacement.size}:$beforeTitle->$title",
        )
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecrView(ecr, replacement))
    }

    @Transactional
    fun submit(scopeId: String, ecrId: String, actor: Actor, expected: Long, input: EcrSubmit): PdmWriteResponse<EcrView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            locked.requireDraftOwner(findEcr(scopeId, ecrId).ownerId, actor)
        }
        val ecr = lockEcr(scopeId, ecrId)
        if (ecr.status != EcrStatus.DRAFT) throw PlmException.invalidTransition("ECR 초안일 때만 상신할 수 있습니다.")
        val current = itemsOf(ecr.id)
        if (current.isEmpty()) throw PlmException.invalidInput(ViolationCode.REQUIRED, "items", "변경 대상이 하나 이상 필요합니다.")
        requireReleased(current.map { ReleaseItem(it.entityType, it.entityId, null, it.revisionId) })
        if (actor.userId in input.approverIds) {
            throw PlmException.invalidInput(ViolationCode.SELF_APPROVAL, "approverIds", "자신을 결재자로 지정할 수 없습니다.")
        }
        access.requireApprovers(scopeId, input.approverIds)
        engine.submit(
            SubmitApprovalCommand(
                subject = ref(ecr),
                scope = PdmRefs.scope(scopeId),
                subjectTitle = ecr.title,
                approverIds = input.approverIds,
                requester = actor,
            ),
        )
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.ecrView(ecr, current))
    }

    /** 승인된 ECR의 제목·사유로 빈 ECO 초안을 만들어 연결한다. 생성과 연결은 한 트랜잭션이고 범위 버전은 1만 오른다. */
    @Transactional
    fun createEco(scopeId: String, ecrId: String, actor: Actor, expected: Long, input: EcrEcoCreate): PdmWriteResponse<EcoView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            findEcr(scopeId, ecrId)
            locked.requireEditor()
        }
        val number = requireEcoNumber(input.number)
        val ecr = lockEcr(scopeId, ecrId)
        if (ecr.status != EcrStatus.APPROVED) throw PlmException.invalidTransition("승인된 ECR에서만 ECO를 만들 수 있습니다.")
        if (ecr.ecoId != null) throw PlmException.invalidTransition("이미 ECO가 연결된 ECR입니다.")
        val eco = ecos.insertDraft(audit, scopeId, number, ecr.title, ecr.reason, actor)
        ecr.ecoId = eco.id
        audit.record(actor.userId, PdmRefs.scope(scopeId), ref(ecr), "PDM_ECR_ECO_LINKED", afterState = eco.number)
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, ecoViews.ecoView(eco, emptyList()))
    }

    private fun itemsOf(ecrId: String): List<PdmEcrItem> = items.findAllByEcrIdOrderBySortNoAscIdAsc(ecrId)

    private fun ref(ecr: PdmEcr) = PdmRefs.ref(PdmRefs.ECR, ecr.id)

    private fun findEcr(scopeId: String, ecrId: String): PdmEcr =
        EntityIds.findCanonical(ecrId) { ecrs.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("ECR을 찾을 수 없습니다.")

    private fun lockEcr(scopeId: String, ecrId: String): PdmEcr =
        ecrs.findByIdAndScopeIdForUpdate(ecrId, scopeId) ?: throw PlmException.notFound("ECR을 찾을 수 없습니다.")

    /** 릴리스 대상 SPI를 그대로 쓰려고 고정 개정을 toRevisionId에 담는다. */
    private fun parseItems(inputs: List<EcrItemInput>): List<ReleaseItem> = inputs.mapIndexed { index, item ->
        if (item.entityType !in PdmRefs.RELEASABLE) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "items[$index].entityType", "변경 요청할 수 없는 대상 유형입니다.")
        }
        if (item.entityId.isBlank() || item.revisionId.isBlank() || item.entityId.length > 64) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "items[$index]", "대상 ID와 개정 ID를 확인하세요.")
        }
        ReleaseItem(item.entityType, item.entityId, null, item.revisionId)
    }

    /** 대상과 개정이 없거나 비표준 표기이거나 다른 부모·다른 범위 소속이면 구분 없이 같은 404다. */
    private fun requireTargetsInScope(scopeId: String, targets: List<ReleaseItem>) {
        if (!targets.all { EntityIds.isCanonical(it.entityId) && EntityIds.isCanonical(it.toRevisionId) }) throw targetNotFound()
        val described = coordinator.describe(scopeId, targets)
        targets.forEach {
            val info = described[it.toRevisionId]
            if (info?.entityType != it.entityType || info.entityId != it.entityId) throw targetNotFound()
        }
    }

    private fun requireDistinctTargets(targets: List<ReleaseItem>) {
        val seen = mutableSetOf<Pair<String, String>>()
        targets.firstOrNull { !seen.add(it.entityType to it.entityId) }?.let { item ->
            throw PlmException.invalidInput(
                "ECR 대상을 확인하세요.",
                Violation(ViolationCode.DUPLICATE_VALUE, "같은 대상을 두 번 넣을 수 없습니다.", "items", item.entityId),
            )
        }
    }

    private fun requireReleased(targets: List<ReleaseItem>) {
        val found = revisions.findAll(targets.map { it.toRevisionId })
        val violations = targets.filter { found[it.toRevisionId]?.lifecycleState != LifecycleState.RELEASED }.map {
            Violation(ViolationCode.REFERENCE_NOT_FOUND, "발행된 개정만 변경 요청 대상으로 지정할 수 있습니다.", "items", it.entityId)
        }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("ECR 대상을 확인하세요.", *violations.toTypedArray())
    }

    private fun targetNotFound() = PlmException.notFound("ECR 대상을 찾을 수 없습니다.")

    private fun requireText(raw: String, field: String, label: String, max: Int): String {
        val value = raw.trim()
        if (value.isEmpty()) throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "${label}을(를) 입력하세요.")
        if (value.length > max) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, field, "${label}은(는) ${max}자 이하입니다.")
        return value
    }

    private companion object {
        const val MAX_TITLE_LENGTH = 255
        const val MAX_REASON_LENGTH = 1000
    }
}
