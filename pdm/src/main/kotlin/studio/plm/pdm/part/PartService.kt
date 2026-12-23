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
import java.util.Locale

/** 품목 마스터·개정·조회. 최신 개정만 편집하고 지나간 반복은 남겨 둔다. */
@Service
class PartService(
    private val access: PdmAccess,
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
) {
    private data class Fields(val name: String, val description: String?, val unit: String)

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
        val selected = if (revisionId == null) {
            latest
        } else {
            val row = revisionId.takeIf(EntityIds::isCanonical)?.let { partRevisions.findByIdAndPartId(it, part.id) }
                ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
            revisions.find(row.id) ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
        }
        val attributes = partRevisions.findByIdAndPartId(selected.id, part.id)
            ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
        return PdmItemResponse(scope.version, part.view(attributes, selected, latest.id))
    }

    @Transactional
    fun create(scopeId: String, actor: Actor, expected: Long, input: PartCreate): PdmWriteResponse<PartView> {
        access.lockForWrite(scopeId, actor, expected) { it.requireEditor() }
        val number = PdmNumbers.normalize(input.number, "number")
        val fields = normalize(input.name, input.description, input.unit)
        if (parts.existsByScopeIdAndNumber(scopeId, number)) throw PlmException.duplicate("이미 사용 중인 품번입니다.")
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
            afterState = "${part.number} ${label(revision)}",
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), part.view(attributes, revision, revision.id))
    }

    @Transactional
    fun put(scopeId: String, partId: String, actor: Actor, expected: Long, input: PartPut): PdmWriteResponse<PartView> {
        lateinit var part: PdmPart
        access.lockForWrite(scopeId, actor, expected) { locked ->
            part = requirePart(scopeId, partId)
            locked.requireDraftOwner(part.ownerId, actor)
        }
        lockMaster(scopeId, partId)
        val owner = PdmRefs.ref(PdmRefs.PART, partId)
        val latest = requireLatest(part)
        revisions.lockAll(listOf(latest.id))
        requireEditable(latest)
        val fields = normalize(input.name, input.description, input.unit)
        val attributes = partRevisions.findByIdAndPartId(latest.id, partId)
            ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
        val before = "${attributes.name} ${attributes.unit}"
        attributes.name = fields.name
        attributes.description = fields.description
        attributes.unit = fields.unit
        partRevisions.saveAndFlush(attributes)
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "PART_UPDATED",
            beforeState = before,
            afterState = "${attributes.name} ${attributes.unit}",
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), part.view(attributes, latest, latest.id))
    }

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
        lockMaster(scopeId, partId)
        val owner = PdmRefs.ref(PdmRefs.PART, partId)
        val latest = requireLatest(part)
        revisions.lockAll(listOf(latest.id))
        val allowed = when (input.change) {
            RevisionChange.NEW_ITERATION -> latest.lifecycleState == LifecycleState.IN_WORK
            RevisionChange.NEW_REVISION -> latest.lifecycleState == LifecycleState.RELEASED
        }
        if (!allowed) {
            throw PlmException.invalidTransition(
                when (input.change) {
                    RevisionChange.NEW_ITERATION -> "새 반복은 최신 개정이 작성 중일 때만 만들 수 있습니다."
                    RevisionChange.NEW_REVISION -> "새 개정은 최신 개정이 발행된 뒤에만 만들 수 있습니다."
                },
            )
        }
        val previous = partRevisions.findByIdAndPartId(latest.id, partId)
            ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
        val created = revisions.create(
            CreateRevisionCommand(owner, PdmRefs.scope(scopeId), input.note, null, actor, input.change),
        )
        val attributes = partRevisions.saveAndFlush(
            PdmPartRevision(created.id, partId, previous.name, previous.description, previous.unit),
        )
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "PART_REVISION_CREATED",
            beforeState = label(latest),
            afterState = label(created),
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), part.view(attributes, created, created.id))
    }

    /** 릴리스 대상과 참조 해석도 이 조회 창구를 쓴다. 범위 확인은 호출자가 먼저 한다. */
    internal fun requirePart(scopeId: String, partId: String): PdmPart =
        partId.takeIf(EntityIds::isCanonical)?.let { parts.findByIdAndScopeId(it, scopeId) }
            ?: throw PlmException.notFound("품목을 찾을 수 없습니다.")

    internal fun requireLatest(part: PdmPart): RevisionView =
        revisions.findLatest(PdmRefs.ref(PdmRefs.PART, part.id)) ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")

    private fun lockMaster(scopeId: String, partId: String): PdmPart =
        parts.findForUpdate(partId, scopeId) ?: throw PlmException.notFound("품목을 찾을 수 없습니다.")

    private fun requireEditable(latest: RevisionView) {
        if (latest.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("최신 작성 중 개정만 편집할 수 있습니다.")
        }
    }

    private fun normalize(name: String, description: String?, unit: String): Fields {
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
        return Fields(cleanName, cleanDescription, cleanUnit)
    }

    private fun PdmPart.view(attributes: PdmPartRevision, revision: RevisionView, latestRevisionId: String) = PartView(
        id = id,
        number = number,
        ownerId = ownerId,
        name = attributes.name,
        description = attributes.description,
        unit = attributes.unit,
        revision = PdmRevisionView.of(revision),
        latestRevisionId = latestRevisionId,
    )

    private fun label(revision: RevisionView) = "${revision.revisionLabel}.${revision.iteration}"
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
