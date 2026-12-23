package studio.plm.pdm.bom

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
import studio.plm.core.common.ErrorCode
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
import studio.plm.pdm.api.BomCreate
import studio.plm.pdm.api.BomDetail
import studio.plm.pdm.api.BomDiff
import studio.plm.pdm.api.BomDiffEntry
import studio.plm.pdm.api.BomDiffKind
import studio.plm.pdm.api.BomLineInput
import studio.plm.pdm.api.BomLineView
import studio.plm.pdm.api.BomPut
import studio.plm.pdm.api.BomRevisionCreate
import studio.plm.pdm.api.BomSummary
import studio.plm.pdm.api.BomTree
import studio.plm.pdm.api.BomTreeNode
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmQuantity
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRevisionView
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.WhereUsedPath
import studio.plm.pdm.api.WhereUsedStep
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.part.PdmPart
import studio.plm.pdm.part.PdmPartRepository
import studio.plm.pdm.part.PdmPartRevision
import studio.plm.pdm.part.PdmPartRevisionRepository
import java.math.BigDecimal
import java.util.UUID

/** EBOM 작성·조회·트리·역조회·개정 diff. 개정은 core_revision만 바꾸고 라인은 불변 계보 키로 대응한다. */
@Service
class BomService(
    private val access: PdmAccess,
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
) {
    private data class ValidatedLine(
        val lineKey: String?,
        val sortNo: Int,
        val childPart: PdmPart,
        val childPartRevisionId: String,
        val childBomRevisionId: String?,
        val quantity: BigDecimal,
        val unit: String,
        val note: String?,
    )

    @Transactional(readOnly = true)
    fun list(scopeId: String, partId: String?, actor: Actor): PdmItemsResponse<BomSummary> {
        val scope = access.requireRead(scopeId, actor)
        if (partId != null) requirePart(scopeId, partId, "품목을 찾을 수 없습니다.")
        val views = boms.findAllByScopeId(scopeId)
            .filter { partId == null || it.rootPartId == partId }
        return PdmItemsResponse(scope.version, summaries(views))
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, bomId: String, revisionId: String?, actor: Actor): PdmItemResponse<BomDetail> {
        val scope = access.requireRead(scopeId, actor)
        val bom = requireBom(scopeId, bomId)
        val latest = requireCurrentRevision(bom)
        val (row, core) = if (revisionId == null) latest else requireRevision(bom.id, revisionId)
        return PdmItemResponse(scope.version, detail(scopeId, bom, row, core, latest.first.id))
    }

    @Transactional
    fun create(scopeId: String, actor: Actor, expected: Long, input: BomCreate): PdmWriteResponse<BomDetail> {
        lateinit var rootPart: PdmPart
        lateinit var rootAttributes: PdmPartRevision
        access.lockForWrite(scopeId, actor, expected) { locked ->
            rootPart = requirePart(scopeId, input.rootPartId, "루트 품목을 찾을 수 없습니다.")
            rootAttributes = requirePartRevisionInScope(scopeId, input.rootPartRevisionId, "루트 품목 개정을 찾을 수 없습니다.")
            locked.requireEditor()
        }
        if (input.usage != BomUsage.EBOM) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "usage", "현재는 EBOM만 만들 수 있습니다.")
        }
        if (rootAttributes.partId != rootPart.id) {
            throw mismatch("rootPartRevisionId", "루트 품목 개정이 루트 품목에 속하지 않습니다.")
        }
        if (boms.existsByScopeIdAndRootPartIdAndUsage(scopeId, rootPart.id, input.usage)) {
            throw PlmException.duplicate("이미 같은 루트 품목의 BOM이 있습니다.")
        }
        val bom = boms.saveAndFlush(PdmBomView(scopeId, rootPart.id, input.usage, actor.userId))
        val owner = PdmRefs.ref(PdmRefs.BOM, bom.id)
        val revision = revisions.create(
            CreateRevisionCommand(owner, PdmRefs.scope(scopeId), null, null, actor, RevisionChange.NEW_REVISION),
        )
        val row = bomRevisions.saveAndFlush(PdmBomRevision(revision.id, bom.id, rootPart.id, input.rootPartRevisionId))
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "BOM_CREATED",
            afterState = "${rootPart.number} ${label(revision)}",
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), detail(scopeId, bom, row, revision, revision.id))
    }

    @Transactional
    fun put(scopeId: String, bomId: String, actor: Actor, expected: Long, input: BomPut): PdmWriteResponse<BomDetail> {
        lateinit var bom: PdmBomView
        access.lockForWrite(scopeId, actor, expected) { locked ->
            bom = requireBom(scopeId, bomId)
            requirePartRevisionInScope(scopeId, input.rootPartRevisionId, "루트 품목 개정을 찾을 수 없습니다.")
            requireLineReferencesInScope(scopeId, input.lines)
            locked.requireDraftOwner(bom.ownerId, actor)
        }
        boms.findForUpdate(bomId, scopeId) ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")
        val owner = PdmRefs.ref(PdmRefs.BOM, bomId)
        val latest = revisions.findLatest(owner) ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        revisions.lockAll(listOf(latest.id))
        if (latest.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("최신 작성 중 BOM 개정만 편집할 수 있습니다.")
        }
        val row = bomRevisions.findByIdAndBomId(latest.id, bomId)
            ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        requireRootRevision(scopeId, bom.rootPartId, input.rootPartRevisionId)
        if (input.rootPartRevisionId != row.rootPartRevisionId && lines.existsByChildBomRevisionId(row.id)) {
            throw PlmException(ErrorCode.REFERENCE_IN_USE, "다른 BOM이 하위로 고정한 개정의 루트 개정은 바꿀 수 없습니다.")
        }
        val existing = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(row.id).associateBy { it.lineKey }
        val validated = validateLines(scopeId, input.lines, existing.keys)
        requireAcyclic(scopeId, bom.rootPartId, validated, excludeRevisionId = row.id)
        val beforeLines = existing.size
        if (input.rootPartRevisionId != row.rootPartRevisionId) {
            row.rootPartRevisionId = input.rootPartRevisionId
            bomRevisions.saveAndFlush(row)
        }
        applyLines(row.id, existing, validated)
        lines.flush()
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "BOM_UPDATED",
            beforeState = "lines=$beforeLines",
            afterState = "lines=${validated.size}",
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), detail(scopeId, bom, row, latest, latest.id))
    }

    @Transactional(readOnly = true)
    fun revisions(scopeId: String, bomId: String, actor: Actor): PdmItemsResponse<PdmRevisionView> {
        val scope = access.requireRead(scopeId, actor)
        requireBom(scopeId, bomId)
        val history = revisions.history(PdmRefs.ref(PdmRefs.BOM, bomId))
        return PdmItemsResponse(scope.version, history.map { PdmRevisionView.of(it) })
    }

    @Transactional
    fun createRevision(
        scopeId: String,
        bomId: String,
        actor: Actor,
        expected: Long,
        input: BomRevisionCreate,
    ): PdmWriteResponse<BomDetail> {
        lateinit var bom: PdmBomView
        access.lockForWrite(scopeId, actor, expected) { locked ->
            bom = requireBom(scopeId, bomId)
            requirePartRevisionInScope(scopeId, input.rootPartRevisionId, "루트 품목 개정을 찾을 수 없습니다.")
            locked.requireDraftOwner(bom.ownerId, actor)
        }
        boms.findForUpdate(bomId, scopeId) ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")
        val owner = PdmRefs.ref(PdmRefs.BOM, bomId)
        val latest = revisions.findLatest(owner) ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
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
        requireRootRevision(scopeId, bom.rootPartId, input.rootPartRevisionId)
        val previous = bomRevisions.findByIdAndBomId(latest.id, bomId)
            ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        val oldLines = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(previous.id)
        val created = revisions.create(
            CreateRevisionCommand(owner, PdmRefs.scope(scopeId), input.note, null, actor, input.change),
        )
        val row = bomRevisions.saveAndFlush(PdmBomRevision(created.id, bomId, bom.rootPartId, input.rootPartRevisionId))
        oldLines.forEach { old ->
            lines.save(
                PdmBomLine(
                    bomRevisionId = row.id,
                    lineKey = old.lineKey,
                    sortNo = old.sortNo,
                    childPartId = old.childPartId,
                    childPartRevisionId = old.childPartRevisionId,
                    childBomRevisionId = old.childBomRevisionId,
                    quantity = old.quantity,
                    unit = old.unit,
                    note = old.note,
                ),
            )
        }
        lines.flush()
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "BOM_REVISION_CREATED",
            beforeState = label(latest),
            afterState = label(created),
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), detail(scopeId, bom, row, created, created.id))
    }

    @Transactional(readOnly = true)
    fun tree(scopeId: String, bomId: String, revisionId: String?, actor: Actor): PdmItemResponse<BomTree> {
        val scope = access.requireRead(scopeId, actor)
        val bom = requireBom(scopeId, bomId)
        val (row, _) = if (revisionId == null) requireCurrentRevision(bom) else requireRevision(bom.id, revisionId)
        val nodes = mutableListOf<BomTreeNode>()
        val cache = mutableMapOf<String, List<BomLineView>>()

        fun linesOf(bomRevisionId: String): List<BomLineView> = cache.getOrPut(bomRevisionId) {
            val rows = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(bomRevisionId)
            val views = toLineViews(rows)
            rows.map { views.getValue(it.id) }
        }

        fun walk(bomRevisionId: String, path: List<String>, parentQuantity: BigDecimal, depth: Int, visiting: Set<String>) {
            linesOf(bomRevisionId).forEach { line ->
                val childPath = path + line.lineKey
                val total = parentQuantity.multiply(PdmQuantity.parse(line.quantity, "quantity"))
                nodes += BomTreeNode(
                    path = childPath,
                    depth = depth,
                    line = line,
                    totalQuantity = PdmQuantity.format(total),
                )
                if (nodes.size > MAX_TREE_NODES) {
                    throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "tree", "BOM 트리 노드는 ${MAX_TREE_NODES}개를 넘을 수 없습니다.")
                }
                val childBomRevisionId = line.childBomRevisionId
                if (childBomRevisionId != null && childBomRevisionId !in visiting) {
                    walk(childBomRevisionId, childPath, total, depth + 1, visiting + childBomRevisionId)
                }
            }
        }

        walk(row.id, emptyList(), BigDecimal.ONE, 1, setOf(row.id))
        return PdmItemResponse(
            scope.version,
            BomTree(
                bomId = bom.id,
                bomRevisionId = row.id,
                rootPartId = bom.rootPartId,
                rootPartRevisionId = row.rootPartRevisionId,
                nodes = nodes,
            ),
        )
    }

    @Transactional(readOnly = true)
    fun diff(
        scopeId: String,
        bomId: String,
        fromRevisionId: String,
        toRevisionId: String,
        actor: Actor,
    ): PdmItemResponse<BomDiff> {
        val scope = access.requireRead(scopeId, actor)
        val bom = requireBom(scopeId, bomId)
        val (fromRow, _) = requireRevision(bom.id, fromRevisionId)
        val (toRow, _) = requireRevision(bom.id, toRevisionId)
        val fromLines = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(fromRow.id).associateBy { it.lineKey }
        val toLines = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(toRow.id).associateBy { it.lineKey }
        val fromViews = toLineViews(fromLines.values.toList())
        val toViews = toLineViews(toLines.values.toList())
        val keys = (fromLines.keys + toLines.keys).sorted()
        val entries = keys.mapNotNull { key ->
            val beforeRow = fromLines[key]
            val afterRow = toLines[key]
            val before = beforeRow?.let { fromViews.getValue(it.id) }
            val after = afterRow?.let { toViews.getValue(it.id) }
            val kinds = buildList {
                when {
                    beforeRow == null -> add(BomDiffKind.ADDED)
                    afterRow == null -> add(BomDiffKind.REMOVED)
                    else -> {
                        if (beforeRow.quantity.compareTo(afterRow.quantity) != 0) add(BomDiffKind.QUANTITY_CHANGED)
                        if (beforeRow.childPartId != afterRow.childPartId ||
                            beforeRow.childPartRevisionId != afterRow.childPartRevisionId ||
                            beforeRow.childBomRevisionId != afterRow.childBomRevisionId
                        ) add(BomDiffKind.REVISION_CHANGED)
                        if (beforeRow.sortNo != afterRow.sortNo || beforeRow.unit != afterRow.unit || beforeRow.note != afterRow.note) {
                            add(BomDiffKind.ATTRIBUTE_CHANGED)
                        }
                    }
                }
            }
            if (kinds.isEmpty()) null else BomDiffEntry(key, kinds, before, after)
        }
        return PdmItemResponse(scope.version, BomDiff(bomId, fromRevisionId, toRevisionId, entries))
    }

    @Transactional(readOnly = true)
    fun whereUsed(scopeId: String, partId: String, revisionId: String?, actor: Actor): PdmItemsResponse<WhereUsedPath> {
        val scope = access.requireRead(scopeId, actor)
        val part = requirePart(scopeId, partId, "품목을 찾을 수 없습니다.")
        val targetRevision = if (revisionId == null) {
            val latest = revisions.findLatest(PdmRefs.ref(PdmRefs.PART, part.id))
                ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
            partRevisions.findByIdAndPartId(latest.id, part.id)
                ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
            latest
        } else {
            revisionId.takeIf(EntityIds::isCanonical)?.let { partRevisions.findByIdAndPartId(it, part.id) }
                ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
            revisions.find(revisionId) ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
        }

        val allLines = lines.findAllInScope(scopeId)
        val scopeRevisions = bomRevisions.findAllInScope(scopeId).associateBy { it.id }
        val scopeBoms = boms.findAllByScopeId(scopeId).associateBy { it.id }
        val scopeParts = parts.findAllByScopeIdOrderByNumber(scopeId).associateBy { it.id }
        val coreRevisions = revisions.findAll(scopeRevisions.keys)

        fun step(line: PdmBomLine): WhereUsedStep? {
            val bomRevision = scopeRevisions[line.bomRevisionId] ?: return null
            val bom = scopeBoms[bomRevision.bomId] ?: return null
            val core = coreRevisions[bomRevision.id] ?: return null
            val rootPart = scopeParts[bomRevision.rootPartId] ?: return null
            return WhereUsedStep(
                bomId = bom.id,
                bomRevisionId = bomRevision.id,
                usage = bom.usage,
                revisionLabel = core.revisionLabel,
                iteration = core.iteration,
                state = core.lifecycleState,
                rootPartId = rootPart.id,
                rootPartNumber = rootPart.number,
                rootPartRevisionId = bomRevision.rootPartRevisionId,
                lineKey = line.lineKey,
                quantity = PdmQuantity.format(line.quantity),
            )
        }

        val upstream = allLines.filter { it.childBomRevisionId != null }.groupBy { it.childBomRevisionId!! }
        fun sortLines(rows: List<PdmBomLine>) = rows.sortedWith(
            compareBy(
                { scopeRevisions[it.bomRevisionId]?.rootPartId?.let { id -> scopeParts[id]?.number } ?: "" },
                { it.bomRevisionId },
                { it.lineKey },
            ),
        )

        var expanded = 0
        val result = mutableListOf<WhereUsedPath>()
        val current = ArrayList<WhereUsedStep>()

        fun visit(line: PdmBomLine, visited: Set<String>) {
            val currentStep = step(line) ?: return
            expanded++
            if (expanded > MAX_TREE_NODES) {
                throw PlmException.invalidInput(
                    ViolationCode.OUT_OF_RANGE,
                    "where-used",
                    "BOM 역조회 전개 항목이 ${MAX_TREE_NODES}개를 넘을 수 없습니다.",
                )
            }
            current.add(currentStep)
            val parents = if (line.bomRevisionId in visited) {
                emptyList()
            } else {
                sortLines(upstream[line.bomRevisionId].orEmpty())
            }
            if (parents.isEmpty()) {
                result += WhereUsedPath(current.toList())
            } else {
                val nextVisited = visited + line.bomRevisionId
                parents.forEach { parent -> visit(parent, nextVisited) }
            }
            current.removeAt(current.lastIndex)
        }

        val direct = sortLines(allLines.filter { it.childPartId == part.id && it.childPartRevisionId == targetRevision.id })
        direct.forEach { line -> visit(line, emptySet()) }
        return PdmItemsResponse(scope.version, result)
    }

    private fun requirePart(scopeId: String, partId: String, notFoundMessage: String): PdmPart =
        partId.takeIf(EntityIds::isCanonical)?.let { parts.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound(notFoundMessage)

    private fun requireBom(scopeId: String, bomId: String): PdmBomView =
        bomId.takeIf(EntityIds::isCanonical)?.let { boms.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")

    private fun requireCurrentRevision(bom: PdmBomView): Pair<PdmBomRevision, RevisionView> {
        val owner = PdmRefs.ref(PdmRefs.BOM, bom.id)
        val core = revisions.findLatest(owner) ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        val row = bomRevisions.findByIdAndBomId(core.id, bom.id)
            ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        return row to core
    }

    private fun requireRevision(bomId: String, revisionId: String): Pair<PdmBomRevision, RevisionView> {
        val row = revisionId.takeIf(EntityIds::isCanonical)?.let { bomRevisions.findByIdAndBomId(it, bomId) }
            ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        val core = revisions.find(revisionId) ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        return row to core
    }

    private fun requireRootRevision(scopeId: String, rootPartId: String, revisionId: String): PdmPartRevision {
        val rootPart = parts.findByIdAndScopeId(rootPartId, scopeId)
            ?: throw PlmException.notFound("루트 품목을 찾을 수 없습니다.")
        val attributes = requirePartRevisionInScope(scopeId, revisionId, "루트 품목 개정을 찾을 수 없습니다.")
        if (attributes.partId != rootPart.id) throw mismatch("rootPartRevisionId", "루트 품목 개정이 루트 품목에 속하지 않습니다.")
        return attributes
    }

    /** 다른 범위의 개정은 존재 여부를 숨겨 404로, 같은 범위의 다른 품목 개정은 400 불일치로 거부한다. */
    private fun requirePartRevisionInScope(scopeId: String, revisionId: String, notFoundMessage: String): PdmPartRevision {
        val attributes = revisionId.takeIf(EntityIds::isCanonical)?.let { partRevisions.findById(it).orElse(null) }
            ?: throw PlmException.notFound(notFoundMessage)
        val owner = parts.findById(attributes.partId).orElse(null)?.takeIf { it.scopeId == scopeId }
            ?: throw PlmException.notFound(notFoundMessage)
        return attributes
    }

    /** 버전보다 먼저 판정할 라인 참조의 소속만 확인한다. 형식·불일치·순환은 버전 확인 뒤 [validateLines]와 [requireAcyclic]이 본다. */
    private fun requireLineReferencesInScope(scopeId: String, inputs: List<BomLineInput>) {
        val partIds = inputs.map { it.childPartId }.toSet()
        val revisionIds = inputs.map { it.childPartRevisionId }.toSet()
        val bomRevisionIds = inputs.mapNotNull { it.childBomRevisionId }.toSet()
        if (!partIds.all(EntityIds::isCanonical)) throw PlmException.notFound("자품목을 찾을 수 없습니다.")
        if (!revisionIds.all(EntityIds::isCanonical)) throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
        if (!bomRevisionIds.all(EntityIds::isCanonical)) throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
        val attributes = partRevisions.findAllById(revisionIds)
        val scopeParts = parts.findAllById(partIds + attributes.map { it.partId }).filter { it.scopeId == scopeId }.map { it.id }.toSet()
        if (!scopeParts.containsAll(partIds)) throw PlmException.notFound("자품목을 찾을 수 없습니다.")
        if (attributes.size != revisionIds.size || attributes.any { it.partId !in scopeParts }) {
            throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
        }
        if (bomRevisionIds.isNotEmpty() && bomRevisions.findAllInScopeByIds(scopeId, bomRevisionIds).size != bomRevisionIds.size) {
            throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
        }
    }

    private fun validateLines(scopeId: String, inputs: List<BomLineInput>, existingKeys: Set<String>): List<ValidatedLine> {
        val seenKeys = mutableSetOf<String>()
        return inputs.mapIndexed { index, input ->
            val prefix = "lines[$index]"
            val lineKey = input.lineKey
            if (lineKey != null) {
                if (lineKey.isBlank() || lineKey.length > 36) {
                    throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "$prefix.lineKey", "라인 키는 1~36자입니다.")
                }
                if (!seenKeys.add(lineKey)) {
                    throw PlmException.invalidInput(
                        "라인 키가 중복됐습니다.",
                        Violation(ViolationCode.DUPLICATE_VALUE, "라인 키가 중복됐습니다.", "$prefix.lineKey"),
                    )
                }
                if (lineKey !in existingKeys) {
                    throw PlmException.invalidInput(
                        "현재 개정에 없는 라인 키입니다.",
                        Violation(ViolationCode.REFERENCE_NOT_FOUND, "현재 개정에 없는 라인 키입니다.", "$prefix.lineKey"),
                    )
                }
            }
            if (input.sortNo < 0) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "$prefix.sortNo", "정렬 번호는 0 이상입니다.")
            }
            val quantity = PdmQuantity.parse(input.quantity, "$prefix.quantity")
            val unit = input.unit.trim()
            if (unit.isEmpty() || unit.length > 16) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "$prefix.unit", "단위는 1~16자입니다.")
            }
            val note = input.note?.trim()?.takeIf { it.isNotEmpty() }
            if ((note?.length ?: 0) > 1000) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "$prefix.note", "비고는 1000자 이하입니다.")
            }
            val childPart = parts.findByIdAndScopeId(input.childPartId, scopeId)
                ?: throw PlmException.notFound("자품목을 찾을 수 없습니다.")
            val childAttributes = requirePartRevisionInScope(scopeId, input.childPartRevisionId, "자품목 개정을 찾을 수 없습니다.")
            if (childAttributes.partId != childPart.id) {
                throw mismatch("$prefix.childPartRevisionId", "자품목 개정이 자품목에 속하지 않습니다.")
            }
            val childBomRevisionId = input.childBomRevisionId
            if (childBomRevisionId != null) {
                val childBomRevision = bomRevisions.findById(childBomRevisionId).orElse(null)
                    ?: throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
                val childBom = boms.findById(childBomRevision.bomId).orElse(null)
                    ?.takeIf { it.scopeId == scopeId }
                    ?: throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
                if (childBomRevision.rootPartId != childPart.id || childBomRevision.rootPartRevisionId != input.childPartRevisionId) {
                    throw mismatch("$prefix.childBomRevisionId", "하위 BOM의 루트 개정과 자품목 개정이 다릅니다.")
                }
            }
            ValidatedLine(lineKey, input.sortNo, childPart, input.childPartRevisionId, childBomRevisionId, quantity, unit, note)
        }
    }

    private fun requireAcyclic(
        scopeId: String,
        rootPartId: String,
        proposed: List<ValidatedLine>,
        excludeRevisionId: String,
    ) {
        val scopeRevisions = bomRevisions.findAllInScope(scopeId).associateBy { it.id }
        val adjacency = mutableMapOf<String, MutableList<String>>()
        lines.findAllInScope(scopeId)
            .filter { it.bomRevisionId != excludeRevisionId }
            .forEach { line ->
                val root = scopeRevisions[line.bomRevisionId]?.rootPartId ?: return@forEach
                adjacency.getOrPut(root) { mutableListOf() } += line.childPartId
            }
        proposed.forEach { line ->
            adjacency.getOrPut(rootPartId) { mutableListOf() } += line.childPart.id
        }

        fun reachesRoot(childPartId: String): Boolean {
            if (childPartId == rootPartId) return true
            val seen = mutableSetOf<String>()
            val stack = ArrayDeque<String>()
            stack.addAll(adjacency[childPartId].orEmpty())
            while (stack.isNotEmpty()) {
                val next = stack.removeLast()
                if (next == rootPartId) return true
                if (seen.add(next)) stack.addAll(adjacency[next].orEmpty())
            }
            return false
        }

        val violations = proposed.mapIndexedNotNull { index, line ->
            if (reachesRoot(line.childPart.id)) {
                Violation(
                    ViolationCode.COMPONENT_CYCLE,
                    "품목 순환을 만들 수 없습니다.",
                    "lines[$index].childPartId",
                    line.childPart.id,
                )
            } else {
                null
            }
        }
        if (violations.isNotEmpty()) throw PlmException(ErrorCode.BOM_CYCLE, "BOM에 직접·간접 순환을 만들 수 없습니다.", violations)
    }

    private fun applyLines(revisionId: String, existing: Map<String, PdmBomLine>, validated: List<ValidatedLine>) {
        val providedKeys = validated.mapNotNull { it.lineKey }.toSet()
        validated.forEach { line ->
            val key = line.lineKey ?: UUID.randomUUID().toString()
            val row = existing[key]
            if (row != null) {
                row.sortNo = line.sortNo
                row.childPartId = line.childPart.id
                row.childPartRevisionId = line.childPartRevisionId
                row.childBomRevisionId = line.childBomRevisionId
                row.quantity = line.quantity
                row.unit = line.unit
                row.note = line.note
                lines.save(row)
            } else {
                lines.save(
                    PdmBomLine(
                        bomRevisionId = revisionId,
                        lineKey = key,
                        sortNo = line.sortNo,
                        childPartId = line.childPart.id,
                        childPartRevisionId = line.childPartRevisionId,
                        childBomRevisionId = line.childBomRevisionId,
                        quantity = line.quantity,
                        unit = line.unit,
                        note = line.note,
                    ),
                )
            }
        }
        existing.values.filter { it.lineKey !in providedKeys }.forEach { lines.delete(it) }
    }

    private fun detail(
        scopeId: String,
        bom: PdmBomView,
        row: PdmBomRevision,
        core: RevisionView,
        latestRevisionId: String,
    ): BomDetail {
        val rootPart = parts.findByIdAndScopeId(bom.rootPartId, scopeId)
            ?: throw PlmException.notFound("루트 품목을 찾을 수 없습니다.")
        val rootAttributes = partRevisions.findById(row.rootPartRevisionId).orElse(null)
            ?: throw PlmException.notFound("루트 품목 개정을 찾을 수 없습니다.")
        val rows = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(row.id)
        val views = toLineViews(rows)
        return BomDetail(
            id = bom.id,
            usage = bom.usage,
            ownerId = bom.ownerId,
            rootPartId = bom.rootPartId,
            rootPartNumber = rootPart.number,
            rootPartName = rootAttributes.name,
            rootPartRevisionId = row.rootPartRevisionId,
            revision = PdmRevisionView.of(core),
            latestRevisionId = latestRevisionId,
            lines = rows.map { views.getValue(it.id) },
        )
    }

    private fun summaries(views: List<PdmBomView>): List<BomSummary> {
        if (views.isEmpty()) return emptyList()
        val latest = revisions.findLatest(ModuleCodes.PDM, PdmRefs.BOM, views.map { it.id })
        val revisionRows = bomRevisions.findAllById(latest.values.map { it.id }).associateBy { it.id }
        val partsById = parts.findAllById(views.map { it.rootPartId }.toSet()).associateBy { it.id }
        val attributes = partRevisions.findAllById(revisionRows.values.map { it.rootPartRevisionId }.toSet()).associateBy { it.id }
        return views.mapNotNull { view ->
            val core = latest[view.id] ?: return@mapNotNull null
            val row = revisionRows[core.id] ?: return@mapNotNull null
            val part = partsById[view.rootPartId] ?: return@mapNotNull null
            val rootAttributes = attributes[row.rootPartRevisionId] ?: return@mapNotNull null
            BomSummary(
                id = view.id,
                usage = view.usage,
                ownerId = view.ownerId,
                rootPartId = view.rootPartId,
                rootPartNumber = part.number,
                rootPartName = rootAttributes.name,
                rootPartRevisionId = row.rootPartRevisionId,
                revision = PdmRevisionView.of(core),
            )
        }.sortedWith(compareBy({ it.rootPartNumber }, { it.id }))
    }

    private fun toLineViews(rows: List<PdmBomLine>): Map<String, BomLineView> {
        if (rows.isEmpty()) return emptyMap()
        val partsById = parts.findAllById(rows.map { it.childPartId }.toSet()).associateBy { it.id }
        val revisionIds = rows.map { it.childPartRevisionId }.toSet()
        val attributes = partRevisions.findAllById(revisionIds).associateBy { it.id }
        val coreRevisions = revisions.findAll(revisionIds)
        val childBomRevisionIds = rows.mapNotNull { it.childBomRevisionId }.toSet()
        val childBomIds = if (childBomRevisionIds.isEmpty()) {
            emptyMap()
        } else {
            bomRevisions.findAllById(childBomRevisionIds).associate { it.id to it.bomId }
        }
        return rows.associate { row ->
            val part = partsById[row.childPartId] ?: throw PlmException.notFound("자품목을 찾을 수 없습니다.")
            val attribute = attributes[row.childPartRevisionId] ?: throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
            val core = coreRevisions[row.childPartRevisionId] ?: throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
            row.id to BomLineView(
                lineKey = row.lineKey,
                sortNo = row.sortNo,
                childPartId = part.id,
                childPartNumber = part.number,
                childPartName = attribute.name,
                childPartRevisionId = row.childPartRevisionId,
                childPartRevisionLabel = core.revisionLabel,
                childPartIteration = core.iteration,
                childBomId = row.childBomRevisionId?.let { childBomIds[it] },
                childBomRevisionId = row.childBomRevisionId,
                quantity = PdmQuantity.format(row.quantity),
                unit = row.unit,
                note = row.note,
            )
        }
    }

    private fun mismatch(field: String, message: String): Nothing =
        throw PlmException.invalidInput(message, Violation(ViolationCode.COMPONENT_MISMATCH, message, field))

    private fun label(revision: RevisionView) = "${revision.revisionLabel}.${revision.iteration}"

    private companion object {
        const val MAX_TREE_NODES = 5000
    }
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms")
class BomController(private val service: BomService) {
    @GetMapping
    fun list(@PathVariable scopeId: String, @RequestParam(required = false) partId: String?, actor: Actor) =
        service.list(scopeId, partId, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@PathVariable scopeId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: BomCreate) =
        service.create(scopeId, actor, expected.value, input)

    @GetMapping("/{bomId}")
    fun get(@PathVariable scopeId: String, @PathVariable bomId: String, @RequestParam(required = false) revisionId: String?, actor: Actor) =
        service.get(scopeId, bomId, revisionId, actor)

    @PutMapping("/{bomId}")
    fun put(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: BomPut,
    ) = service.put(scopeId, bomId, actor, expected.value, input)

    @GetMapping("/{bomId}/revisions")
    fun revisions(@PathVariable scopeId: String, @PathVariable bomId: String, actor: Actor) =
        service.revisions(scopeId, bomId, actor)

    @PostMapping("/{bomId}/revisions")
    @ResponseStatus(HttpStatus.CREATED)
    fun createRevision(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: BomRevisionCreate,
    ) = service.createRevision(scopeId, bomId, actor, expected.value, input)

    @GetMapping("/{bomId}/tree")
    fun tree(@PathVariable scopeId: String, @PathVariable bomId: String, @RequestParam(required = false) revisionId: String?, actor: Actor) =
        service.tree(scopeId, bomId, revisionId, actor)

    @GetMapping("/{bomId}/diff")
    fun diff(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        @RequestParam fromRevisionId: String,
        @RequestParam toRevisionId: String,
        actor: Actor,
    ) = service.diff(scopeId, bomId, fromRevisionId, toRevisionId, actor)
}

/** 품목 역조회는 BOM 라인을 읽으므로 bom 패키지가 경로만 맡는다. part 패키지는 bom을 모른다. */
@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/parts/{partId}/where-used")
class WhereUsedController(private val service: BomService) {
    @GetMapping
    fun whereUsed(
        @PathVariable scopeId: String,
        @PathVariable partId: String,
        @RequestParam(required = false) revisionId: String?,
        actor: Actor,
    ) = service.whereUsed(scopeId, partId, revisionId, actor)
}
