package studio.plm.pdm.bom

import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pdm.api.BomDetail
import studio.plm.pdm.api.BomLineInput
import studio.plm.pdm.api.BomPut
import studio.plm.pdm.api.BomRevisionCreate
import studio.plm.pdm.api.BomSummary
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.BomUsageFilter
import studio.plm.pdm.api.MbomCreate
import studio.plm.pdm.api.MbomCreatedLine
import studio.plm.pdm.api.MbomDraftSourceCorrection
import studio.plm.pdm.api.MbomLineInput
import studio.plm.pdm.api.MbomLineMapping
import studio.plm.pdm.api.MbomMappingInput
import studio.plm.pdm.api.MbomPut
import studio.plm.pdm.api.MbomQuantityComparison
import studio.plm.pdm.api.MbomQuantityState
import studio.plm.pdm.api.MbomSaveResult
import studio.plm.pdm.api.MbomSourceRevisionCreate
import studio.plm.pdm.api.MbomSourceView
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmQuantity
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.part.PdmPartRepository
import studio.plm.pdm.part.PdmPartRevisionRepository
import studio.plm.pdm.shared.displayLabel
import java.math.BigDecimal
import java.util.UUID

/** 발행된 EBOM 개정을 원본으로 고정한 MBOM의 생성과 저장과 새 개정, BOM 목록·상세에 더하는 원본 정보. */
@Service
class MbomService(
    private val access: PdmAccess,
    private val service: BomService,
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val sources: PdmMbomSourceRepository,
    private val issuedSources: IssuedMbomSources,
    private val maps: PdmMbomLineMapRepository,
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
    private val properties: PdmBomProperties,
) {
    private val structure = MbomStructure(boms, bomRevisions, lines, sources, revisions)

    @Transactional(readOnly = true)
    fun list(scopeId: String, partId: String?, usage: BomUsageFilter, actor: Actor): PdmItemsResponse<BomSummary> {
        val found = service.list(scopeId, partId, actor, usage)
        val views = issuedSources.sourceViews(scopeId, found.items.filter { it.usage == BomUsage.MBOM }.map { it.revision.revisionId })
        return found.copy(items = found.items.map { item -> views[item.revision.revisionId]?.let { item.copy(source = it) } ?: item })
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, bomId: String, revisionId: String?, actor: Actor): PdmItemResponse<BomDetail> {
        val found = service.get(scopeId, bomId, revisionId, actor)
        return if (found.item.usage == BomUsage.MBOM) found.copy(item = withSource(scopeId, found.item)) else found
    }

    /** 원본의 직접 행을 새 라인 키로 복사하고 1:1로 대응시킨다. 원본이 고정한 하위 EBOM 개정도 그대로 고정한다. */
    @Transactional
    fun create(scopeId: String, actor: Actor, expected: Long, input: MbomCreate): PdmWriteResponse<BomDetail> {
        lateinit var ebom: PdmBomView
        lateinit var source: PdmBomRevision
        access.lockForWrite(scopeId, actor, expected) { locked ->
            ebom = EntityIds.findCanonical(input.sourceBomId) { boms.findByIdAndScopeId(it, scopeId) }
                ?: throw PlmException.notFound("원본 BOM을 찾을 수 없습니다.")
            source = EntityIds.findCanonical(input.sourceRevisionId) { bomRevisions.findByIdAndBomId(it, ebom.id) }
                ?: throw PlmException.notFound("원본 BOM 개정을 찾을 수 없습니다.")
            locked.requireEditor()
        }
        if (ebom.usage != BomUsage.EBOM) {
            throw PlmException.invalidInput(ViolationCode.COMPONENT_MISMATCH, "sourceBomId", "EBOM만 원본으로 고를 수 있습니다.")
        }
        val sourceCore = revisions.find(source.id) ?: throw PlmException.notFound("원본 BOM 개정을 찾을 수 없습니다.")
        if (sourceCore.lifecycleState != LifecycleState.RELEASED) {
            throw PlmException.invalidInput(ViolationCode.COMPONENT_NOT_RELEASED, "sourceRevisionId", "발행된 EBOM 개정만 원본으로 고를 수 있습니다.")
        }
        if (boms.existsByScopeIdAndRootPartIdAndUsage(scopeId, ebom.rootPartId, BomUsage.MBOM)) {
            throw PlmException.duplicate("이미 같은 루트 품목의 MBOM이 있습니다.")
        }
        val sourceLines = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(source.id)
        if (structure.unreleasedEboms(sourceLines.mapNotNull { it.childBomRevisionId }.toSet()).isNotEmpty()) {
            throw PlmException.invalidInput(ViolationCode.COMPONENT_NOT_RELEASED, "sourceRevisionId", "원본이 고정한 하위 EBOM 개정이 발행되지 않았습니다.")
        }
        requireAcyclic(scopeId, ebom.rootPartId, sourceLines)

        issuedSources.releasedDesign(scopeId, ebom.id, source.id)
            ?: throw PlmException.notFound("원본 BOM 개정을 찾을 수 없습니다.")
        val rootPart = parts.findByIdAndScopeId(ebom.rootPartId, scopeId) ?: throw PlmException.notFound("루트 품목을 찾을 수 없습니다.")
        val bom = boms.saveAndFlush(PdmBomView(scopeId, rootPart.id, BomUsage.MBOM, actor.userId))
        val owner = PdmRefs.ref(PdmRefs.BOM, bom.id)
        val revision = revisions.create(CreateRevisionCommand(owner, PdmRefs.scope(scopeId), null, null, actor, RevisionChange.NEW_REVISION))
        bomRevisions.saveAndFlush(PdmBomRevision(revision.id, bom.id, rootPart.id, source.rootPartRevisionId))
        val copies = sourceLines.associateWith { it.copyTo(revision.id, UUID.randomUUID().toString()) }
        lines.saveAllAndFlush(copies.values)
        sources.saveAndFlush(PdmMbomSource(revision.id, source.id))
        maps.saveAllAndFlush(copies.map { (old, new) -> PdmMbomLineMap(PdmMbomLineMapId(revision.id, new.lineKey, old.lineKey), source.id) })
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "BOM_CREATED",
            afterState = "${rootPart.number} ${revision.displayLabel}; usage=MBOM; source=${ebom.id} ${sourceCore.displayLabel}; lines=${sourceLines.size}",
        )
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, get(scopeId, bom.id, revision.id, actor).item)
    }

    /** 라인과 대응을 한 트랜잭션에서 바꾼다. 일반 저장과 같은 순서로 권한과 버전과 상태를 확인한다. */
    @Transactional
    fun put(scopeId: String, bomId: String, actor: Actor, expected: Long, input: MbomPut): PdmWriteResponse<MbomSaveResult> {
        val lineInputs = input.lines.map { it.toBomLine() }
        val draft = service.openDraft(scopeId, bomId, actor, expected, BomPut(input.rootPartRevisionId, lineInputs), BomUsage.MBOM)
        requireLineIds(input.lines)
        val validated = service.validateLines(scopeId, lineInputs, draft)
        requireReleasedEboms(lineInputs)
        val revisionId = draft.row.id
        val source = requireSource(scopeId, revisionId)
        val targets = requireMappings(input, lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(source.ebomRevisionId).map { it.lineKey }.toSet())
        requireAcyclic(scopeId, draft, lineInputs)

        val before = maps.findLinks(revisionId).toSet()
        // 새 라인은 아직 키가 없어 이미 있는 대응일 수 없다.
        val kept = targets.mapNotNullTo(mutableSetOf()) { (index, sourceKey) -> input.lines[index].lineKey?.let { MbomLineMapping(it, sourceKey) } }
        val removed = before - kept
        // 지울 라인을 가리키는 대응은 FK 때문에 라인보다 먼저 지운다. 대응을 하나라도 잃는 라인은 전부 지우고 남길 것을 다시 넣는다.
        val cleared = removed.mapTo(mutableSetOf()) { it.lineKey }
        cleared.chunked(DELETE_CHUNK).forEach { maps.deleteLinks(revisionId, it) }
        val saved = service.saveLines(scopeId, draft, input.rootPartRevisionId, validated, actor)
        val after = targets.map { (index, sourceKey) -> MbomLineMapping(saved.lineKeys[index], sourceKey) }
        val added = after.filter { it !in before }
        maps.saveAllAndFlush(after.filter { it !in before || it.lineKey in cleared }.map { PdmMbomLineMap(PdmMbomLineMapId(revisionId, it.lineKey, it.sourceLineKey), source.ebomRevisionId) })
        if (added.isNotEmpty() || removed.isNotEmpty()) {
            audit.record(
                actor.userId,
                PdmRefs.scope(scopeId),
                PdmRefs.ref(PdmRefs.BOM, bomId),
                "MBOM_MAPPINGS_UPDATED",
                beforeState = "mappings=${before.size}",
                afterState = "mappings=${after.size}; added=${added.size}; removed=${removed.size}",
            )
        }
        val created = input.lines.mapIndexedNotNull { index, line -> line.clientLineId?.let { MbomCreatedLine(it, saved.lineKeys[index]) } }
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), MbomSaveResult(withSource(scopeId, saved.detail), created))
    }

    /** 새 반복이나 개정. MBOM이면 원본 개정과 대응도 같은 라인 키로 복사하며 이전 개정의 것은 그대로 둔다. */
    @Transactional
    fun createRevision(scopeId: String, bomId: String, actor: Actor, expected: Long, input: BomRevisionCreate): PdmWriteResponse<BomDetail> {
        val created = service.createRevision(scopeId, bomId, actor, expected, input) { previous ->
            val designId = requireSource(scopeId, previous).ebomRevisionId
            { next -> copySource(previous, next, designId) }
        }
        return if (created.result.usage == BomUsage.MBOM) created.copy(result = withSource(scopeId, created.result)) else created
    }

    @Transactional
    fun switchSource(
        scopeId: String,
        bomId: String,
        actor: Actor,
        expected: Long,
        input: MbomSourceRevisionCreate,
    ): PdmWriteResponse<BomDetail> = pinNewSource(scopeId, bomId, actor, expected, input, RevisionChange.NEW_REVISION)

    /**
     * Opt-in correction of an unreleased MBOM. It pins the reviewed later release on a NEW iteration of the latest IN_WORK revision.
     * The corrected iteration, its pin and its links are never rewritten, and nothing is released.
     */
    @Transactional
    fun correctDraftSource(
        scopeId: String,
        bomId: String,
        actor: Actor,
        expected: Long,
        input: MbomDraftSourceCorrection,
    ): PdmWriteResponse<BomDetail> = pinNewSource(
        scopeId, bomId, actor, expected,
        MbomSourceRevisionCreate(input.mbomRevisionId, input.sourceEbomRevisionId, input.targetEbomRevisionId, input.acknowledgeLostLinks),
        RevisionChange.NEW_ITERATION,
    ) {
        // After 404, 403 and 409 version checks, so the switch does not reveal hidden records.
        if (!properties.draftSourceCorrectionEnabled) {
            throw PlmException.invalidTransition("작성 중인 MBOM의 원본 정정 기능이 꺼져 있습니다. MBOM을 발행한 뒤 새 개정에서 원본을 바꾸세요.")
        }
        if (!input.acknowledgeCorrection) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "acknowledgeCorrection", "새 반복의 원본 개정과 대응 변경을 확인하세요.")
        }
    }

    /** [change] decides the eligible base: NEW_REVISION needs a RELEASED latest revision and NEW_ITERATION an IN_WORK one. */
    private fun pinNewSource(
        scopeId: String,
        bomId: String,
        actor: Actor,
        expected: Long,
        input: MbomSourceRevisionCreate,
        change: RevisionChange,
        requireAllowed: () -> Unit = {},
    ): PdmWriteResponse<BomDetail> {
        lateinit var bom: PdmBomView
        lateinit var base: PdmBomRevision
        lateinit var source: PdmBomRevision
        lateinit var target: PdmBomRevision
        access.lockForWrite(scopeId, actor, expected) { locked ->
            bom = EntityIds.findCanonical(bomId) { boms.findByIdAndScopeId(it, scopeId) }
                ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")
            base = EntityIds.findCanonical(input.mbomRevisionId) { bomRevisions.findByIdAndBomId(it, bom.id) }
                ?: throw PlmException.notFound("MBOM 개정을 찾을 수 없습니다.")
            val ids = setOf(input.sourceEbomRevisionId, input.targetEbomRevisionId)
            if (!ids.all(EntityIds::isCanonical)) throw PlmException.notFound("EBOM 개정을 찾을 수 없습니다.")
            val scoped = bomRevisions.findAllInScopeByIds(scopeId, ids).associateBy { it.id }
            source = scoped[input.sourceEbomRevisionId] ?: throw PlmException.notFound("원본 개정을 찾을 수 없습니다.")
            target = scoped[input.targetEbomRevisionId] ?: throw PlmException.notFound("대상 개정을 찾을 수 없습니다.")
            locked.requireDraftOwner(bom.ownerId, actor)
        }
        requireAllowed()
        if (bom.usage != BomUsage.MBOM) {
            throw PlmException.invalidInput(ViolationCode.COMPONENT_MISMATCH, "bomId", "MBOM만 원본을 바꿀 수 있습니다.")
        }
        if (sources.findById(base.id).orElse(null)?.ebomRevisionId != source.id) throw PlmException.staleVersion()
        requireSwitchableDesigns(scopeId, bom, base, source, target)
        val plan = planSourceSwitch(
            base.id, source.id, target.id, maps.findLinks(base.id),
            lines.findAllByBomRevisionIdIn(setOf(source.id, target.id)),
        )
        val created = service.createLockedRevision(
            scopeId, bom, actor, BomRevisionCreate(change, base.rootPartRevisionId),
            prepareMbom = { _ -> { id ->
                sources.saveAndFlush(PdmMbomSource(id, target.id))
                maps.saveAllAndFlush(plan.kept.map {
                    PdmMbomLineMap(PdmMbomLineMapId(id, it.lineKey, it.sourceLineKey), target.id)
                })
            } },
            switch = plan,
            acknowledgeLostLinks = input.acknowledgeLostLinks,
        )
        return created.copy(result = withSource(scopeId, created.result))
    }

    /**
     * Validate the engineering side of an explicit switch for a caller that holds the scope lock and has matched the stored pin.
     * Check order decides which error is reported. A scoped design that is unapproved or has another root is 400. Missing or wrongly owned records are 404.
     */
    private fun requireSwitchableDesigns(
        scopeId: String,
        bom: PdmBomView,
        base: PdmBomRevision,
        source: PdmBomRevision,
        target: PdmBomRevision,
    ) {
        val ebom = boms.findByIdAndScopeId(source.bomId, scopeId) ?: throw PlmException.notFound("원본을 찾을 수 없습니다.")
        if (ebom.usage != BomUsage.EBOM || target.bomId != ebom.id || ebom.rootPartId != bom.rootPartId ||
            listOf(source, target, base).any { it.rootPartId != bom.rootPartId }
        ) {
            throw PlmException.invalidInput(ViolationCode.COMPONENT_MISMATCH, "targetEbomRevisionId", "같은 루트의 원본 EBOM을 선택하세요.")
        }
        val from = revisions.find(source.id) ?: throw PlmException.notFound("원본을 찾을 수 없습니다.")
        val to = revisions.find(target.id) ?: throw PlmException.notFound("대상을 찾을 수 없습니다.")
        if (from.ownerRef != PdmRefs.ref(PdmRefs.BOM, ebom.id, source.id) ||
            to.ownerRef != PdmRefs.ref(PdmRefs.BOM, ebom.id, target.id)
        ) throw PlmException.notFound("EBOM 개정을 찾을 수 없습니다.")
        if (from.lifecycleState != LifecycleState.RELEASED || to.lifecycleState != LifecycleState.RELEASED) {
            throw PlmException.invalidInput(ViolationCode.COMPONENT_NOT_RELEASED, "targetEbomRevisionId", "발행된 EBOM 개정을 선택하세요.")
        }
        if (to.sequenceNo <= from.sequenceNo) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "targetEbomRevisionId", "원본보다 나중에 만든 발행 개정을 선택하세요.")
        }
        // Validate both exact pins, even when the direct engineering rows are identical.
        val root = parts.findByIdAndScopeId(ebom.rootPartId, scopeId) ?: throw PlmException.notFound("루트 품목을 찾을 수 없습니다.")
        requireReleasedSwitchRoot(root.id, source.rootPartRevisionId, "sourceEbomRevisionId")
        requireReleasedSwitchRoot(root.id, target.rootPartRevisionId, "targetEbomRevisionId")
    }

    private fun requireReleasedSwitchRoot(partId: String, revisionId: String, field: String) {
        val row = EntityIds.findCanonical(revisionId) { partRevisions.findByIdAndPartId(it, partId) }
            ?: throw PlmException.notFound("루트 품목 개정을 찾을 수 없습니다.")
        val core = revisions.find(row.id)?.takeIf { it.ownerRef == PdmRefs.ref(PdmRefs.PART, partId, revisionId) }
            ?: throw PlmException.notFound("루트 품목 개정을 찾을 수 없습니다.")
        if (core.lifecycleState != LifecycleState.RELEASED) {
            throw PlmException.invalidInput(ViolationCode.COMPONENT_NOT_RELEASED, field, "발행된 루트 품목 개정이 필요합니다.")
        }
    }

    private fun requireSource(scopeId: String, revisionId: String): MbomSourceView =
        issuedSources.sourceView(scopeId, revisionId)
            ?: throw PlmException.notFound("MBOM의 원본을 찾을 수 없습니다.")

    private fun copySource(fromRevisionId: String, toRevisionId: String, ebomRevisionId: String) {
        sources.saveAndFlush(PdmMbomSource(toRevisionId, ebomRevisionId))
        maps.saveAllAndFlush(
            maps.findAllByIdMbomRevisionId(fromRevisionId)
                .map { PdmMbomLineMap(PdmMbomLineMapId(toRevisionId, it.id.mbomLineKey, it.id.ebomLineKey), it.ebomRevisionId) },
        )
    }

    private fun MbomLineInput.toBomLine() =
        BomLineInput(lineKey, sortNo, childPartId, childPartRevisionId, childBomRevisionId, quantity, unit, note)

    /** 기존 라인은 라인 키만, 새 라인은 요청 안에서 유일한 임시 ID만 갖는다. */
    private fun requireLineIds(inputs: List<MbomLineInput>) {
        val seen = mutableSetOf<String>()
        inputs.forEachIndexed { index, input ->
            val field = "lines[$index].clientLineId"
            val id = input.clientLineId
            if (id == null) {
                if (input.lineKey == null) throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "새 라인에는 임시 ID가 필요합니다.")
                return@forEachIndexed
            }
            if (input.lineKey != null) throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, "기존 라인에는 임시 ID를 쓸 수 없습니다.")
            if (id.isBlank() || id.length > 36) throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, "임시 ID는 1~36자입니다.")
            if (!seen.add(id)) throw PlmException.invalidInput(ViolationCode.DUPLICATE_VALUE, field, "임시 ID가 중복됐습니다.")
        }
    }

    private fun requireReleasedEboms(inputs: List<BomLineInput>) {
        val open = structure.unreleasedEboms(inputs.mapNotNull { it.childBomRevisionId }.toSet()).toSet()
        val index = inputs.indexOfFirst { it.childBomRevisionId in open }
        if (index >= 0) {
            throw PlmException.invalidInput(
                ViolationCode.COMPONENT_NOT_RELEASED,
                "lines[$index].childBomRevisionId",
                "MBOM의 하위로는 이미 발행된 EBOM 개정만 고정할 수 있습니다.",
            )
        }
    }

    /** 대응마다 요청 라인의 번호와 원본 라인 키. 요청에 없는 라인과 원본 개정에 없는 라인은 거절한다. */
    private fun requireMappings(input: MbomPut, sourceKeys: Set<String>): List<Pair<Int, String>> {
        val byKey = mutableMapOf<String, Int>()
        val byClientId = mutableMapOf<String, Int>()
        input.lines.forEachIndexed { index, line ->
            line.lineKey?.let { byKey[it] = index }
            line.clientLineId?.let { byClientId[it] = index }
        }
        val seen = mutableSetOf<Pair<Int, String>>()
        return input.mappings.mapIndexed { index, mapping ->
            val prefix = "mappings[$index]"
            if ((mapping.targetLineKey == null) == (mapping.clientLineId == null)) {
                val code = if (mapping.targetLineKey == null) ViolationCode.REQUIRED else ViolationCode.INVALID_FORMAT
                throw PlmException.invalidInput(code, "$prefix.targetLineKey", "라인 키와 임시 ID 중 하나로 라인을 가리켜야 합니다.")
            }
            val line = if (mapping.targetLineKey != null) byKey[mapping.targetLineKey] else byClientId[mapping.clientLineId]
            if (line == null) {
                val field = if (mapping.targetLineKey != null) "targetLineKey" else "clientLineId"
                throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, "$prefix.$field", "저장할 라인에 없는 대상입니다.")
            }
            if (mapping.sourceLineKey !in sourceKeys) {
                throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, "$prefix.sourceLineKey", "원본 개정에 없는 라인 키입니다.")
            }
            (line to mapping.sourceLineKey).also {
                if (!seen.add(it)) throw PlmException.invalidInput(ViolationCode.DUPLICATE_VALUE, prefix, "대응이 중복됐습니다.")
            }
        }
    }

    private fun requireAcyclic(scopeId: String, draft: BomDraft, inputs: List<BomLineInput>) {
        val children = inputs.map { MbomChild(it.childPartId, it.childBomRevisionId) }
        val cyclic = structure.cyclicChildren(scopeId, draft.bom.rootPartId, children, excludeRevisionId = draft.row.id)
        if (cyclic.isEmpty()) return
        throw PlmException(
            ErrorCode.BOM_CYCLE,
            "MBOM에 직접·간접 순환을 만들 수 없습니다.",
            cyclic.map { Violation(ViolationCode.COMPONENT_CYCLE, "품목 순환을 만들 수 없습니다.", "lines[$it].childPartId", children[it].partId) },
        )
    }

    private fun requireAcyclic(scopeId: String, rootPartId: String, sourceLines: List<PdmBomLine>) {
        val cyclic = structure.cyclicChildren(scopeId, rootPartId, sourceLines.map { MbomChild(it.childPartId, it.childBomRevisionId) })
        if (cyclic.isEmpty()) return
        val partIds = cyclic.map { sourceLines[it].childPartId }.distinct()
        throw PlmException(
            ErrorCode.BOM_CYCLE,
            "원본 행을 복사하면 MBOM에 직접·간접 순환이 생깁니다.",
            partIds.map { Violation(ViolationCode.COMPONENT_CYCLE, "품목 순환을 만들 수 없습니다.", "sourceRevisionId", it) },
        )
    }

    private fun withSource(scopeId: String, detail: BomDetail): BomDetail {
        val revisionId = detail.revision.revisionId
        val source = issuedSources.sourceView(scopeId, revisionId) ?: return detail
        val sourceLines = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(source.ebomRevisionId)
        val mbomLines = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(revisionId)
        val bySource = sourceLines.withIndex().associate { (index, line) -> line.lineKey to index }
        val byLine = mbomLines.withIndex().associate { (index, line) -> line.lineKey to index }
        val mappings = maps.findAllByIdMbomRevisionId(revisionId)
            .map { MbomLineMapping(it.id.mbomLineKey, it.id.ebomLineKey) }
            .sortedWith(compareBy({ byLine[it.lineKey] }, { bySource[it.sourceLineKey] }))
        val mapped = mappings.map { it.lineKey }.toSet()
        val mappedSource = mappings.map { it.sourceLineKey }.toSet()
        return detail.copy(
            source = source,
            lineMappings = mappings,
            unmappedSourceLineKeys = sourceLines.map { it.lineKey }.filter { it !in mappedSource },
            unmappedLineKeys = mbomLines.map { it.lineKey }.filter { it !in mapped },
            quantityComparisons = MbomQuantities.compare(mappings, sourceLines, mbomLines),
        )
    }
}

/** 질의 하나에 넣는 라인 키의 수. */
private const val DELETE_CHUNK = 1000

/** 대응으로 이어진 행끼리 묶어 양쪽 수량의 합을 비교한다. DB를 읽지 않는다. */
internal object MbomQuantities {
    /**
     * 묶음은 [mbomLines] 순이고 묶음 안의 키는 각 BOM의 행 순이다. 한 행이 여러 행과 이어져도 합계에는 한 번만 더한다.
     *
     * 묶음 전체의 품목 개정과 단위가 하나일 때만 합을 낸다. 단위 환산이나 대체 품목의 환산은 하지 않는다.
     */
    fun compare(mappings: List<MbomLineMapping>, sourceLines: List<PdmBomLine>, mbomLines: List<PdmBomLine>): List<MbomQuantityComparison> {
        val toSource = mappings.groupBy({ it.lineKey }, { it.sourceLineKey })
        val toLine = mappings.groupBy({ it.sourceLineKey }, { it.lineKey })
        val sourceIndex = sourceLines.withIndex().associateBy { it.value.lineKey }
        val lineIndex = mbomLines.withIndex().associateBy { it.value.lineKey }
        val seen = mutableSetOf<String>()
        return mbomLines.map { it.lineKey }.filter { it in toSource }.mapNotNull { start ->
            if (!seen.add(start)) return@mapNotNull null
            val keys = mutableSetOf(start)
            val sourceKeys = mutableSetOf<String>()
            val pending = ArrayDeque(listOf(start))
            while (pending.isNotEmpty()) {
                toSource[pending.removeLast()].orEmpty().filter(sourceKeys::add).flatMap { toLine[it].orEmpty() }.filter(keys::add).forEach {
                    seen += it
                    pending += it
                }
            }
            comparison(sourceIndex.inOrder(sourceKeys), lineIndex.inOrder(keys))
        }
    }

    /** 묶음마다 전체 행을 훑지 않도록 묶음의 행만 찾아 원래 순서로 놓는다. */
    private fun Map<String, IndexedValue<PdmBomLine>>.inOrder(keys: Set<String>): List<PdmBomLine> =
        keys.mapNotNull(::get).sortedBy { it.index }.map { it.value }

    private fun comparison(source: List<PdmBomLine>, mbom: List<PdmBomLine>): MbomQuantityComparison {
        val comparable = (source + mbom).map { it.childPartRevisionId to it.unit }.distinct().size == 1
        val sourceTotal = source.sumOf { it.quantity }
        val mbomTotal = mbom.sumOf { it.quantity }
        val state = when {
            !comparable -> MbomQuantityState.NOT_COMPARABLE
            sourceTotal.compareTo(mbomTotal) == 0 -> MbomQuantityState.EQUAL
            else -> MbomQuantityState.DIFFERENT
        }
        fun text(total: BigDecimal) = if (comparable) PdmQuantity.format(total) else null
        return MbomQuantityComparison(source.map { it.lineKey }, mbom.map { it.lineKey }, state, text(sourceTotal), text(mbomTotal))
    }
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms")
class MbomController(private val service: MbomService) {
    @PostMapping("/mbom")
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@PathVariable scopeId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: MbomCreate) =
        service.create(scopeId, actor, expected.value, input)

    @PostMapping("/{bomId}/source-revisions")
    @ResponseStatus(HttpStatus.CREATED)
    fun switchSource(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: MbomSourceRevisionCreate,
    ) = service.switchSource(scopeId, bomId, actor, expected.value, input)

    @PostMapping("/{bomId}/draft-source-corrections")
    @ResponseStatus(HttpStatus.CREATED)
    fun correctDraftSource(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: MbomDraftSourceCorrection,
    ) = service.correctDraftSource(scopeId, bomId, actor, expected.value, input)

    @PutMapping("/{bomId}/mbom")
    fun put(@PathVariable scopeId: String, @PathVariable bomId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: MbomPut) =
        service.put(scopeId, bomId, actor, expected.value, input)
}
