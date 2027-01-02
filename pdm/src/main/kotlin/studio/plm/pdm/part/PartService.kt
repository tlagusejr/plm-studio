package studio.plm.pdm.part

import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PartCreate
import studio.plm.pdm.api.PartPut
import studio.plm.pdm.api.PartView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmNumbers
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRevisionCreate
import studio.plm.pdm.api.PdmRevisionView
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.shared.auditExcerpts
import studio.plm.pdm.shared.displayLabel
import studio.plm.pdm.shared.requireChangeAllowed
import java.util.Locale

/** 규칙을 통과해 정리된 편집 필드. */
internal data class PartFields(val name: String, val description: String?, val unit: String)

/** 새로 저장한 품목과 첫 개정. */
internal class CreatedPart(val part: PdmPart, val revision: RevisionView, val attributes: PdmPartRevision)

/** 품목 마스터·개정·조회. 최신 개정만 편집하고 지나간 반복은 남겨 둔다. */
@Service
class PartService(
    private val access: PdmAccess,
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val attachments: PdmPartAttachmentRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
) {
    @Transactional(readOnly = true)
    fun list(scopeId: String, query: String?, actor: Actor): PdmItemsResponse<PartView> {
        val scope = access.requireRead(scopeId, actor)
        val rows = parts.findAllByScopeIdOrderByNumber(scopeId)
        val latest = revisions.findLatest(ModuleCodes.PDM, PdmRefs.PART, rows.map { it.id })
        val attributes = partRevisions.findAllById(latest.values.map { it.id }).associateBy { it.id }
        val needle = query?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() }
        val items = rows.mapNotNull { part ->
            val revision = latest[part.id] ?: return@mapNotNull null
            val attributesRow = attributes[revision.id] ?: return@mapNotNull null
            part.view(attributesRow, revision, revision.id)
        }.filter {
            needle == null ||
                it.number.lowercase(Locale.ROOT).contains(needle) ||
                it.name.lowercase(Locale.ROOT).contains(needle)
        }
        return PdmItemsResponse(scope.version, items)
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, partId: String, revisionId: String?, actor: Actor): PdmItemResponse<PartView> {
        val scope = access.requireRead(scopeId, actor)
        val part = requirePart(scopeId, partId)
        val latest = requireLatest(part)
        val selected = if (revisionId == null) latest else requireRevision(part, revisionId)
        return PdmItemResponse(scope.version, part.view(requireAttributes(part, selected), selected, latest.id))
    }

    @Transactional
    fun create(scopeId: String, actor: Actor, expected: Long, input: PartCreate): PdmWriteResponse<PartView> {
        access.lockForWrite(scopeId, actor, expected) { it.requireEditor() }
        val number = PdmNumbers.normalize(input.number, "number")
        val fields = normalize(input.name, input.description, input.unit)
        if (parts.existsByScopeIdAndNumber(scopeId, number)) throw PlmException.duplicate("이미 사용 중인 품번입니다.")
        val created = insert(scopeId, actor, number, fields)
        return PdmWriteResponse(
            scopeId, access.finishWrite(scopeId), created.part.view(created.attributes, created.revision, created.revision.id),
        )
    }

    /**
     * 품목과 첫 개정을 저장하고 감사를 남긴다. 버전은 호출자가 [PdmAccess.finishWrite]로 올린다.
     *
     * 편집 역할, [PdmNumbers]로 정리한 품번과 그 중복, [normalize]한 필드는 호출자가 먼저 확인한다.
     */
    internal fun insert(scopeId: String, actor: Actor, number: String, fields: PartFields): CreatedPart {
        val part = parts.saveAndFlush(PdmPart(scopeId, number, actor.userId))
        val owner = PdmRefs.ref(PdmRefs.PART, part.id)
        val revision = revisions.create(CreateRevisionCommand(owner, PdmRefs.scope(scopeId), null, null, actor, RevisionChange.NEW_REVISION))
        val attributes = partRevisions.saveAndFlush(
            PdmPartRevision(revision.id, part.id, fields.name, fields.description, fields.unit),
        )
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "PART_CREATED",
            afterState = "${part.number} ${revision.displayLabel}",
        )
        return CreatedPart(part, revision, attributes)
    }

    @Transactional
    fun put(scopeId: String, partId: String, actor: Actor, expected: Long, input: PartPut): PdmWriteResponse<PartView> {
        lateinit var part: PdmPart
        access.lockForWrite(scopeId, actor, expected) { locked ->
            part = requirePart(scopeId, partId)
            locked.requireDraftOwner(part.ownerId, actor)
        }
        val latest = lockLatest(part)
        requireEditable(latest)
        val fields = normalize(input.name, input.description, input.unit)
        val attributes = requireAttributes(part, latest)
        update(scopeId, actor, attributes, fields)
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), part.view(attributes, latest, latest.id))
    }

    /** 잠그고 소유자와 상태를 확인한 최신 개정의 필드를 바꾸고 감사를 남긴다. 버전은 호출자가 올린다. */
    internal fun update(scopeId: String, actor: Actor, attributes: PdmPartRevision, fields: PartFields) {
        val (oldDescription, newDescription) = auditExcerpts(attributes.description, fields.description, MAX_AUDIT_DESCRIPTION)
        val before = describe(attributes, oldDescription)
        attributes.name = fields.name
        attributes.description = fields.description
        attributes.unit = fields.unit
        partRevisions.saveAndFlush(attributes)
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            PdmRefs.ref(PdmRefs.PART, attributes.partId),
            "PART_UPDATED",
            beforeState = before,
            afterState = describe(attributes, newDescription),
        )
    }

    private fun describe(attributes: PdmPartRevision, description: String) =
        "name=${attributes.name},unit=${attributes.unit},description=$description"

    @Transactional(readOnly = true)
    fun revisions(scopeId: String, partId: String, actor: Actor): PdmItemsResponse<PdmRevisionView> {
        val scope = access.requireRead(scopeId, actor)
        requirePart(scopeId, partId)
        val history = revisions.history(PdmRefs.ref(PdmRefs.PART, partId))
        return PdmItemsResponse(scope.version, history.map { PdmRevisionView.of(it) })
    }

    @Transactional
    fun createRevision(
        scopeId: String,
        partId: String,
        actor: Actor,
        expected: Long,
        input: PdmRevisionCreate,
    ): PdmWriteResponse<PartView> {
        lateinit var part: PdmPart
        access.lockForWrite(scopeId, actor, expected) { locked ->
            part = requirePart(scopeId, partId)
            locked.requireDraftOwner(part.ownerId, actor)
        }
        val owner = PdmRefs.ref(PdmRefs.PART, partId)
        val latest = lockLatest(part)
        latest.requireChangeAllowed(input.change)
        val previous = requireAttributes(part, latest)
        val created = revisions.create(
            CreateRevisionCommand(owner, PdmRefs.scope(scopeId), input.note, null, actor, input.change),
        )
        val attributes = partRevisions.saveAndFlush(
            PdmPartRevision(created.id, partId, previous.name, previous.description, previous.unit),
        )
        // PDF·STEP 첨부는 직전 개정의 연결을 그대로 가져온다. 문서가 더 개정됐어도 고정 개정은 바꾸지 않는다.
        attachments.saveAllAndFlush(attachments.findAllByPartRevisionId(latest.id).map { it.copyTo(created.id, actor.userId) })
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "PART_REVISION_CREATED",
            beforeState = latest.displayLabel,
            afterState = created.displayLabel,
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), part.view(attributes, created, created.id))
    }

    /** 릴리스 대상과 참조 해석도 이 조회 창구를 쓴다. 범위 확인은 호출자가 먼저 한다. */
    internal fun requirePart(scopeId: String, partId: String): PdmPart =
        EntityIds.findCanonical(partId) { parts.findByIdAndScopeId(it, scopeId) }
            ?: throw PlmException.notFound("품목을 찾을 수 없습니다.")

    internal fun requireLatest(part: PdmPart): RevisionView =
        revisions.findLatest(PdmRefs.ref(PdmRefs.PART, part.id)) ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")

    internal fun requireRevision(part: PdmPart, revisionId: String): RevisionView =
        EntityIds.findCanonical(revisionId) { partRevisions.findByIdAndPartId(it, part.id) }
            ?.let { revisions.find(it.id) }
            ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")

    private fun requireAttributes(part: PdmPart, revision: RevisionView): PdmPartRevision =
        partRevisions.findByIdAndPartId(revision.id, part.id) ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")

    /** 품목 마스터 → 최신 개정 순으로 잠근다. 범위 루트를 잠근 뒤에만 부른다. */
    internal fun lockLatest(part: PdmPart): RevisionView {
        parts.findForUpdate(part.id, part.scopeId) ?: throw PlmException.notFound("품목을 찾을 수 없습니다.")
        return requireLatest(part).also { revisions.lockAll(listOf(it.id)) }
    }

    internal fun requireEditable(latest: RevisionView) {
        if (latest.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("최신 작성 중 개정만 편집할 수 있습니다.")
        }
    }

    /** 이름·설명·단위 규칙. 어긋난 항목을 모두 담아 거절한다. */
    internal fun normalize(name: String, description: String?, unit: String): PartFields {
        val violations = mutableListOf<Violation>()
        val cleanName = name.trim()
        if (cleanName.isEmpty() || cleanName.length > 200) {
            violations += Violation(ViolationCode.OUT_OF_RANGE, "이름은 1~200자입니다.", "name")
        }
        val cleanDescription = description?.trim()?.takeIf { it.isNotEmpty() }
        if ((cleanDescription?.length ?: 0) > 2000) {
            violations += Violation(ViolationCode.OUT_OF_RANGE, "설명은 2000자 이하입니다.", "description")
        }
        val cleanUnit = unit.trim()
        if (cleanUnit.isEmpty() || cleanUnit.length > 16) {
            violations += Violation(ViolationCode.OUT_OF_RANGE, "단위는 1~16자입니다.", "unit")
        }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("품목 정보를 확인하세요.", *violations.toTypedArray())
        return PartFields(cleanName, cleanDescription, cleanUnit)
    }

    internal fun PdmPart.view(attributes: PdmPartRevision, revision: RevisionView, latestRevisionId: String) = PartView(
        id = id,
        number = number,
        ownerId = ownerId,
        name = attributes.name,
        description = attributes.description,
        unit = attributes.unit,
        revision = PdmRevisionView.of(revision),
        latestRevisionId = latestRevisionId,
    )

    private companion object {
        /** 이름과 단위가 가장 길어도 감사 열 1000자를 넘지 않는 길이. */
        const val MAX_AUDIT_DESCRIPTION = 700
    }
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/parts")
class PartController(private val service: PartService) {
    @GetMapping
    fun list(@PathVariable scopeId: String, @RequestParam(required = false) q: String?, actor: Actor) =
        service.list(scopeId, q, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@PathVariable scopeId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: PartCreate) =
        service.create(scopeId, actor, expected.value, input)

    @GetMapping("/{partId}")
    fun get(@PathVariable scopeId: String, @PathVariable partId: String, @RequestParam(required = false) revisionId: String?, actor: Actor) =
        service.get(scopeId, partId, revisionId, actor)

    @PutMapping("/{partId}")
    fun put(
        @PathVariable scopeId: String,
        @PathVariable partId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: PartPut,
    ) = service.put(scopeId, partId, actor, expected.value, input)

    @GetMapping("/{partId}/revisions")
    fun revisions(@PathVariable scopeId: String, @PathVariable partId: String, actor: Actor) =
        service.revisions(scopeId, partId, actor)

    @PostMapping("/{partId}/revisions")
    @ResponseStatus(HttpStatus.CREATED)
    fun createRevision(
        @PathVariable scopeId: String,
        @PathVariable partId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: PdmRevisionCreate,
    ) = service.createRevision(scopeId, partId, actor, expected.value, input)
}
