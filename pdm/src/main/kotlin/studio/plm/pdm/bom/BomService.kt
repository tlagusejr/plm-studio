package studio.plm.pdm.bom

import org.springframework.boot.context.properties.EnableConfigurationProperties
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
import studio.plm.pdm.api.BomUsageFilter
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmQuantity
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRevisionView
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.WhereUsedPath
import studio.plm.pdm.api.requireDraftOwner
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.part.PdmPart
import studio.plm.pdm.part.PdmPartRepository
import studio.plm.pdm.part.PdmPartRevision
import studio.plm.pdm.part.PdmPartRevisionRepository
import studio.plm.pdm.shared.displayLabel
import studio.plm.pdm.shared.requireChangeAllowed
import java.math.BigDecimal
import java.util.UUID

/** 트리와 역조회가 한 번에 전개하는 항목 수의 상한. */
internal const val MAX_BOM_NODES = 5000

/** 검증을 마친 저장할 라인. */
internal data class ValidatedLine(
    val lineKey: String?,
    val sortNo: Int,
    val childPart: PdmPart,
    val childPartRevisionId: String,
    val childBomRevisionId: String?,
    val quantity: BigDecimal,
    val unit: String,
    val note: String?,
)

/** 라인이 가리키는 품목과 개정과 하위 BOM을 ID로 찾는다. 같은 범위의 것만 담는다. */
internal class LineReferences(
    val parts: Map<String, PdmPart>,
    val partRevisions: Map<String, PdmPartRevision>,
    val bomRevisions: Map<String, PdmBomRevision>,
    val boms: Map<String, PdmBomView>,
)

/** 잠그고 권한과 버전과 상태를 확인한 편집 중인 개정. [existing]은 라인 키 → 저장된 라인이고 [references]는 요청한 라인의 참조다. */
internal class BomDraft(
    val bom: PdmBomView,
    val core: RevisionView,
    val row: PdmBomRevision,
    val existing: Map<String, PdmBomLine>,
    val references: LineReferences,
)

/** 새로 저장한 라인 없는 BOM과 첫 개정. */
internal class CreatedBom(val bom: PdmBomView, val row: PdmBomRevision, val core: RevisionView)

/** 순환을 검사할 개정 하나의 라인 전체. 아직 저장하지 않은 품목과 개정은 겹치지 않는 임시 ID를 쓴다. */
internal class ProposedBom(val rootPartId: String, val revisionId: String, val lines: List<ProposedLine>)

internal class ProposedLine(val childPartId: String, val childBomRevisionId: String?)

/** 저장한 뒤의 상세와, 저장한 라인 순서대로의 라인 키. */
internal class SavedBomLines(val detail: BomDetail, val lineKeys: List<String>)

/**
 * BOM 조회·트리·역조회·개정 diff와 EBOM 작성. 개정은 core_revision만 바꾸고 라인은 불변 계보 키로 대응한다.
 *
 * MBOM 작성과 원본 정보는 [MbomService]가 맡으며, 두 용도가 같은 저장 단계는 여기의 것을 함께 쓴다.
 */
@Service
@EnableConfigurationProperties(PdmBomProperties::class)
class BomService(
    private val access: PdmAccess,
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
    private val properties: PdmBomProperties,
) {
    @Transactional(readOnly = true)
    fun list(scopeId: String, partId: String?, actor: Actor, usage: BomUsageFilter = BomUsageFilter.EBOM): PdmItemsResponse<BomSummary> {
        val scope = access.requireRead(scopeId, actor)
        if (partId != null) requirePart(scopeId, partId, "품목을 찾을 수 없습니다.")
        val views = boms.findAllInListOrder(scopeId)
            .filter { (partId == null || it.rootPartId == partId) && usage.accepts(it.usage) }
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
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "usage", "MBOM은 발행된 EBOM을 원본으로 골라 만듭니다.")
        }
        if (rootAttributes.partId != rootPart.id) {
            throw mismatch("rootPartRevisionId", "루트 품목 개정이 루트 품목에 속하지 않습니다.")
        }
        if (boms.existsByScopeIdAndRootPartIdAndUsage(scopeId, rootPart.id, input.usage)) {
            throw PlmException.duplicate("이미 같은 루트 품목의 BOM이 있습니다.")
        }
        val created = insert(scopeId, actor, rootPart, input.rootPartRevisionId)
        return PdmWriteResponse(
            scopeId, access.finishWrite(scopeId), detail(scopeId, created.bom, created.row, created.core, created.core.id),
        )
    }

    /** 라인 없는 EBOM과 첫 개정을 저장하고 감사를 남긴다. 루트 개정의 소속과 중복은 호출자가 확인하고 버전도 호출자가 올린다. */
    internal fun insert(scopeId: String, actor: Actor, rootPart: PdmPart, rootPartRevisionId: String): CreatedBom {
        val bom = boms.saveAndFlush(PdmBomView(scopeId, rootPart.id, BomUsage.EBOM, actor.userId))
        val owner = PdmRefs.ref(PdmRefs.BOM, bom.id)
        val revision = revisions.create(
            CreateRevisionCommand(owner, PdmRefs.scope(scopeId), null, null, actor, RevisionChange.NEW_REVISION),
        )
        val row = bomRevisions.saveAndFlush(PdmBomRevision(revision.id, bom.id, rootPart.id, rootPartRevisionId))
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            "BOM_CREATED",
            afterState = "${rootPart.number} ${revision.displayLabel}",
        )
        return CreatedBom(bom, row, revision)
    }

    @Transactional
    fun put(scopeId: String, bomId: String, actor: Actor, expected: Long, input: BomPut): PdmWriteResponse<BomDetail> {
        val draft = openDraft(scopeId, bomId, actor, expected, input, BomUsage.EBOM)
        val validated = validateLines(scopeId, input.lines, draft)
        requireAcyclic(scopeId, draft.bom.rootPartId, validated, excludeRevisionId = draft.row.id)
        val saved = saveLines(scopeId, draft, input.rootPartRevisionId, validated, actor)
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), saved.detail)
    }

    /** 소속(404), 권한(403), 버전(409), 용도(400), 상태(409) 순으로 확인하고 최신 개정을 잠근다. */
    internal fun openDraft(scopeId: String, bomId: String, actor: Actor, expected: Long, input: BomPut, usage: BomUsage): BomDraft {
        lateinit var bom: PdmBomView
        lateinit var references: LineReferences
        access.lockForWrite(scopeId, actor, expected) { locked ->
            bom = requireBom(scopeId, bomId)
            requirePartRevisionInScope(scopeId, input.rootPartRevisionId, "루트 품목 개정을 찾을 수 없습니다.")
            references = requireLineReferencesInScope(scopeId, input.lines)
            locked.requireDraftOwner(bom.ownerId, actor)
        }
        requireUsage(bom, usage)
        val latest = lockLatest(bom)
        requireEditable(latest)
        val row = requireRow(bomId, latest.id)
        requireRootRevision(scopeId, bom.rootPartId, input.rootPartRevisionId)
        if (input.rootPartRevisionId != row.rootPartRevisionId && lines.existsByChildBomRevisionId(row.id)) {
            throw PlmException(ErrorCode.REFERENCE_IN_USE, "다른 BOM이 하위로 고정한 개정의 루트 개정은 바꿀 수 없습니다.")
        }
        val existing = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(row.id).associateBy { it.lineKey }
        return BomDraft(bom, latest, row, existing, references)
    }

    /** 루트 개정과 라인 전체를 바꾸고 감사를 남긴다. 버전은 호출자가 [PdmAccess.finishWrite]로 올린다. */
    internal fun saveLines(
        scopeId: String,
        draft: BomDraft,
        rootPartRevisionId: String,
        validated: List<ValidatedLine>,
        actor: Actor,
    ): SavedBomLines {
        val (bom, row) = draft.bom to draft.row
        val beforeRootRevisionId = row.rootPartRevisionId
        val beforeLines = toLineViews(draft.existing.values.toList(), bom.usage).values.toList()
        if (rootPartRevisionId != row.rootPartRevisionId) {
            row.rootPartRevisionId = rootPartRevisionId
            bomRevisions.saveAndFlush(row)
        }
        val lineKeys = applyLines(row.id, draft.existing, validated)
        lines.flush()
        val updated = detail(scopeId, bom, row, draft.core, draft.core.id)
        recordUpdated(scopeId, actor, bom.id, BomChangeSummary.of(beforeRootRevisionId, beforeLines, updated.rootPartRevisionId, updated.lines))
        return SavedBomLines(updated, lineKeys)
    }

    internal fun recordUpdated(scopeId: String, actor: Actor, bomId: String, change: BomChangeSummary) =
        audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.BOM, bomId), "BOM_UPDATED", change.before, change.after)

    internal fun requireEditable(latest: RevisionView) {
        if (latest.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("최신 작성 중 BOM 개정만 편집할 수 있습니다.")
        }
    }

    @Transactional(readOnly = true)
    fun revisions(scopeId: String, bomId: String, actor: Actor): PdmItemsResponse<PdmRevisionView> {
        val scope = access.requireRead(scopeId, actor)
        requireBom(scopeId, bomId)
        val history = revisions.history(PdmRefs.ref(PdmRefs.BOM, bomId))
        return PdmItemsResponse(scope.version, history.map { PdmRevisionView.of(it) })
    }

    /**
     * 라인을 키까지 복사해 새 반복이나 개정을 만든다.
     *
     * @param prepareMbom Validate the locked source before any writes and return the copier for the new revision.
     */
    @Transactional
    fun createRevision(
        scopeId: String,
        bomId: String,
        actor: Actor,
        expected: Long,
        input: BomRevisionCreate,
        prepareMbom: ((String) -> (String) -> Unit)? = null,
    ): PdmWriteResponse<BomDetail> {
        lateinit var bom: PdmBomView
        access.lockForWrite(scopeId, actor, expected) { locked ->
            bom = requireBom(scopeId, bomId)
            requirePartRevisionInScope(scopeId, input.rootPartRevisionId, "루트 품목 개정을 찾을 수 없습니다.")
            locked.requireDraftOwner(bom.ownerId, actor)
        }
        if (prepareMbom == null) requireUsage(bom, BomUsage.EBOM)
        return createLockedRevision(scopeId, bom, actor, input, prepareMbom)
    }

    /** Caller holds the scope lock. Only an explicit source switch supplies a plan. */
    internal fun createLockedRevision(
        scopeId: String,
        bom: PdmBomView,
        actor: Actor,
        input: BomRevisionCreate,
        prepareMbom: ((String) -> (String) -> Unit)?,
        switch: SourceSwitchPlan? = null,
        acknowledgeLostLinks: Boolean = false,
    ): PdmWriteResponse<BomDetail> {
        val bomId = bom.id
        val owner = PdmRefs.ref(PdmRefs.BOM, bomId)
        val latest = lockLatest(bom)
        if (switch != null && latest.id != switch.baseId) throw PlmException.staleVersion()
        latest.requireChangeAllowed(input.change)
        if (switch != null && switch.lost > 0 && !acknowledgeLostLinks) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "acknowledgeLostLinks", "새 개정에서 제외할 대응을 확인하세요.")
        }
        requireRootRevision(scopeId, bom.rootPartId, input.rootPartRevisionId)
        val previous = requireRow(bomId, latest.id)
        val copyMbom = if (bom.usage == BomUsage.MBOM) prepareMbom?.invoke(previous.id) else null
        val oldLines = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(previous.id)
        val created = revisions.create(
            CreateRevisionCommand(owner, PdmRefs.scope(scopeId), input.note, null, actor, input.change),
        )
        val row = bomRevisions.saveAndFlush(PdmBomRevision(created.id, bomId, bom.rootPartId, input.rootPartRevisionId))
        oldLines.forEach { lines.save(it.copyTo(row.id, it.lineKey)) }
        lines.flush()
        copyMbom?.invoke(row.id)
        audit.record(
            actor.userId,
            PdmRefs.scope(scopeId),
            owner,
            when {
                switch == null -> "BOM_REVISION_CREATED"
                input.change == RevisionChange.NEW_ITERATION -> "MBOM_DRAFT_SOURCE_CORRECTED"
                else -> "MBOM_SOURCE_REVISION_CREATED"
            },
            beforeState = switch?.let { "mbom=${latest.id}, source=${it.sourceId}" } ?: latest.displayLabel,
            afterState = switch?.let { "mbom=${created.id}, source=${it.targetId}, kept=${it.kept.size}, lost=${it.lost}" }
                ?: created.displayLabel,
        )
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), detail(scopeId, bom, row, created, created.id))
    }

    /** 트리 API의 조회. 깊이 상한은 서버 설정이며 호출자가 바꿀 수 없다. */
    @Transactional(readOnly = true)
    fun tree(scopeId: String, bomId: String, revisionId: String?, actor: Actor): PdmItemResponse<BomTree> =
        tree(scopeId, bomId, revisionId, actor, properties.treeDepthLimit)

    /** [maxDepth] 레벨을 넘는 전개는 일부만 돌려주지 않고 거절한다. */
    @Transactional(readOnly = true)
    fun tree(scopeId: String, bomId: String, revisionId: String?, actor: Actor, maxDepth: Int): PdmItemResponse<BomTree> {
        val scope = access.requireRead(scopeId, actor)
        val bom = requireBom(scopeId, bomId)
        val (row, _) = if (revisionId == null) requireCurrentRevision(bom) else requireRevision(bom.id, revisionId)
        val nodes = mutableListOf<BomTreeNode>()
        val cache = mutableMapOf<String, List<BomLineView>>()

        // 깊은 BOM에서 호출 스택이 넘치지 않도록 반복문 DFS로 전개한다. 쌓인 프레임이 현재 경로다.
        class Frame(val bomRevisionId: String, val path: List<String>, val quantity: BigDecimal, val lines: Iterator<BomLineView>)
        val stack = ArrayDeque<Frame>()
        val visiting = mutableSetOf<String>()

        fun enter(bomRevisionId: String, usage: BomUsage, path: List<String>, quantity: BigDecimal) {
            visiting += bomRevisionId
            stack.addLast(Frame(bomRevisionId, path, quantity, cache.getOrPut(bomRevisionId) { lineViewsOf(bomRevisionId, usage) }.iterator()))
        }

        enter(row.id, bom.usage, emptyList(), BigDecimal.ONE)
        while (stack.isNotEmpty()) {
            val frame = stack.last()
            if (!frame.lines.hasNext()) {
                stack.removeLast()
                visiting -= frame.bomRevisionId
                continue
            }
            val line = frame.lines.next()
            val depth = stack.size
            if (depth > maxDepth) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "tree", "BOM 레벨은 ${maxDepth}을 넘을 수 없습니다.")
            }
            val childPath = frame.path + line.lineKey
            val total = frame.quantity.multiply(PdmQuantity.parse(line.quantity, "quantity"))
            nodes += BomTreeNode(
                path = childPath,
                depth = depth,
                line = line,
                totalQuantity = PdmQuantity.format(total),
            )
            if (nodes.size > MAX_BOM_NODES) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "tree", "BOM 트리 노드는 ${MAX_BOM_NODES}개를 넘을 수 없습니다.")
            }
            val childBomRevisionId = line.childBomRevisionId
            val childUsage = line.childBomUsage
            if (childBomRevisionId != null && childUsage != null && childBomRevisionId !in visiting) enter(childBomRevisionId, childUsage, childPath, total)
        }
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
        val entries = lineChanges(listOf(fromRow.id to toRow.id)).getValue(toRow.id)
        return PdmItemResponse(scope.version, BomDiff(bomId, fromRevisionId, toRevisionId, entries))
    }

    /** 변경 전·후 개정 ID의 쌍마다 직속 행 차이를 후 개정 ID로 돌려준다. 질의 수는 쌍의 수에 따라 늘지 않는다. 소속은 호출자가 확인한다. */
    internal fun lineChanges(pairs: List<Pair<String, String>>): Map<String, List<BomDiffEntry>> {
        if (pairs.isEmpty()) return emptyMap()
        val rows = lines.findAllByBomRevisionIdIn(pairs.flatMap { it.toList() }.toSet())
        val views = toLineViews(rows, usage = null)
        val byRevision = rows.groupBy { it.bomRevisionId }.mapValues { (_, own) -> own.associateBy { it.lineKey } }
        return pairs.associate { (fromId, toId) ->
            val before = byRevision[fromId].orEmpty()
            val after = byRevision[toId].orEmpty()
            toId to (before.keys + after.keys).sorted().mapNotNull { key ->
                val kinds = diffKinds(before[key], after[key])
                if (kinds.isEmpty()) null else BomDiffEntry(key, kinds, before[key]?.let { views.getValue(it.id) }, after[key]?.let { views.getValue(it.id) })
            }
        }
    }

    /** 같은 라인 키의 변경 종류. 바뀐 것이 없으면 빈 목록이다. */
    private fun diffKinds(before: PdmBomLine?, after: PdmBomLine?): List<BomDiffKind> {
        if (before == null) return listOf(BomDiffKind.ADDED)
        if (after == null) return listOf(BomDiffKind.REMOVED)
        return buildList {
            if (before.quantity.compareTo(after.quantity) != 0) add(BomDiffKind.QUANTITY_CHANGED)
            if (before.childPartId != after.childPartId ||
                before.childPartRevisionId != after.childPartRevisionId ||
                before.childBomRevisionId != after.childBomRevisionId
            ) add(BomDiffKind.REVISION_CHANGED)
            if (before.sortNo != after.sortNo || before.unit != after.unit || before.note != after.note) {
                add(BomDiffKind.ATTRIBUTE_CHANGED)
            }
        }
    }

    @Transactional(readOnly = true)
    fun whereUsed(
        scopeId: String,
        partId: String,
        revisionId: String?,
        actor: Actor,
        usage: BomUsageFilter = BomUsageFilter.EBOM,
    ): PdmItemsResponse<WhereUsedPath> {
        val scope = access.requireRead(scopeId, actor)
        val part = requirePart(scopeId, partId, "품목을 찾을 수 없습니다.")
        val targetRevisionId = requireWhereUsedRevisionId(part, revisionId)

        val scopeBoms = boms.findAllByScopeId(scopeId).associateBy { it.id }
        val scopeParts = parts.findAllByScopeIdOrderByNumber(scopeId).associateBy { it.id }
        // 상한은 요청 하나에 한 번이다. 보지 않는 용도의 자료는 읽지도 세지도 않는다.
        val budget = WhereUsedBudget()
        val traces = BomUsage.entries.filter(usage::accepts).map { selected ->
            val (rows, usedLines) = if (selected == BomUsage.EBOM) ebomStructure(scopeId) else mbomStructure(scopeId)
            BomWhereUsed(usedLines, rows, scopeBoms, scopeParts, revisions.findAll(rows.keys)).trace(part.id, targetRevisionId, budget)
        }
        if (traces.any { it.limitExceeded }) {
            throw PlmException.invalidInput(
                ViolationCode.OUT_OF_RANGE,
                "where-used",
                "BOM 역조회 전개 항목이 ${MAX_BOM_NODES}개를 넘을 수 없습니다.",
            )
        }
        return PdmItemsResponse(scope.version, traces.flatMap { it.paths })
    }

    private fun ebomStructure(scopeId: String): Pair<Map<String, PdmBomRevision>, List<PdmBomLine>> =
        bomRevisions.findAllInScope(scopeId, BomUsage.EBOM).associateBy { it.id } to lines.findAllInScope(scopeId, BomUsage.EBOM)

    /** MBOM 개정과, 거기서부터 실제로 고정한 하위 BOM 개정. 이 안에서 위로 올라가면 언제나 MBOM에서 끝난다. */
    private fun mbomStructure(scopeId: String): Pair<Map<String, PdmBomRevision>, List<PdmBomLine>> {
        val rows = bomRevisions.findAllInScope(scopeId, BomUsage.MBOM).associateByTo(mutableMapOf()) { it.id }
        val used = lines.findAllInScope(scopeId, BomUsage.MBOM).toMutableList()
        val visited = rows.keys.toMutableSet()
        var level: List<PdmBomLine> = used.toList()
        while (true) {
            val pinned = level.mapNotNullTo(mutableSetOf()) { line -> line.childBomRevisionId?.takeIf(visited::add) }
            if (pinned.isEmpty()) return rows to used
            bomRevisions.findAllInScopeByIds(scopeId, pinned).associateByTo(rows) { it.id }
            level = lines.findAllByBomRevisionIdIn(pinned)
            used += level
        }
    }

    /** 고정 개정이 없으면 최신 개정을 쓴다. 다른 품목의 개정은 없는 개정과 같은 404다. */
    private fun requireWhereUsedRevisionId(part: PdmPart, revisionId: String?): String {
        val selectedId = if (revisionId == null) {
            revisions.findLatest(PdmRefs.ref(PdmRefs.PART, part.id))?.id
        } else {
            revisionId.takeIf(EntityIds::isCanonical)
        }
        val row = selectedId?.let { partRevisions.findByIdAndPartId(it, part.id) }
            ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
        if (revisionId != null && revisions.find(row.id) == null) throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
        return row.id
    }

    internal fun requirePart(scopeId: String, partId: String, notFoundMessage: String): PdmPart =
        EntityIds.findCanonical(partId) { parts.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound(notFoundMessage)

    private fun requireBom(scopeId: String, bomId: String): PdmBomView =
        EntityIds.findCanonical(bomId) { boms.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")

    private fun requireCurrentRevision(bom: PdmBomView): Pair<PdmBomRevision, RevisionView> {
        val core = requireLatest(bom)
        return requireRow(bom.id, core.id) to core
    }

    private fun requireRevision(bomId: String, revisionId: String): Pair<PdmBomRevision, RevisionView> {
        if (!EntityIds.isCanonical(revisionId)) throw revisionNotFound()
        val row = requireRow(bomId, revisionId)
        val core = revisions.find(revisionId) ?: throw revisionNotFound()
        return row to core
    }

    private fun requireRow(bomId: String, revisionId: String): PdmBomRevision =
        bomRevisions.findByIdAndBomId(revisionId, bomId) ?: throw revisionNotFound()

    private fun requireLatest(bom: PdmBomView): RevisionView =
        revisions.findLatest(PdmRefs.ref(PdmRefs.BOM, bom.id)) ?: throw revisionNotFound()

    /** BOM 마스터 → 최신 개정 순으로 잠근다. 범위 루트를 잠근 뒤에만 부른다. */
    private fun lockLatest(bom: PdmBomView): RevisionView {
        boms.findForUpdate(bom.id, bom.scopeId) ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")
        return requireLatest(bom).also { revisions.lockAll(listOf(it.id)) }
    }

    /** 일반 저장은 행 대응을 모르므로 MBOM에 열면 원본과의 연결이 사라진다. */
    private fun requireUsage(bom: PdmBomView, usage: BomUsage) {
        if (bom.usage != usage) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "usage", "이 요청으로는 ${usage}만 고칠 수 있습니다.")
        }
    }

    private fun requireRootRevision(scopeId: String, rootPartId: String, revisionId: String) {
        val rootPart = parts.findByIdAndScopeId(rootPartId, scopeId)
            ?: throw PlmException.notFound("루트 품목을 찾을 수 없습니다.")
        val attributes = requirePartRevisionInScope(scopeId, revisionId, "루트 품목 개정을 찾을 수 없습니다.")
        if (attributes.partId != rootPart.id) throw mismatch("rootPartRevisionId", "루트 품목 개정이 루트 품목에 속하지 않습니다.")
    }

    /** 다른 범위의 개정은 존재 여부를 숨겨 404로, 같은 범위의 다른 품목 개정은 400 불일치로 거부한다. */
    private fun requirePartRevisionInScope(scopeId: String, revisionId: String, notFoundMessage: String): PdmPartRevision {
        val attributes = EntityIds.findCanonical(revisionId) { partRevisions.findById(it).orElse(null) }
            ?: throw PlmException.notFound(notFoundMessage)
        parts.findById(attributes.partId).orElse(null)?.takeIf { it.scopeId == scopeId }
            ?: throw PlmException.notFound(notFoundMessage)
        return attributes
    }

    /**
     * 버전보다 먼저 판정할 라인 참조의 소속만 확인한다. 형식·불일치·순환은 버전 확인 뒤 [validateLines]와 [requireAcyclic]이 본다.
     *
     * 읽은 것을 돌려주어 [validateLines]가 행마다 다시 읽지 않게 한다.
     */
    internal fun requireLineReferencesInScope(scopeId: String, inputs: List<BomLineInput>): LineReferences {
        val partIds = inputs.map { it.childPartId }.toSet()
        val revisionIds = inputs.map { it.childPartRevisionId }.toSet()
        val bomRevisionIds = inputs.mapNotNull { it.childBomRevisionId }.toSet()
        if (!partIds.all(EntityIds::isCanonical)) throw PlmException.notFound("자품목을 찾을 수 없습니다.")
        if (!revisionIds.all(EntityIds::isCanonical)) throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
        if (!bomRevisionIds.all(EntityIds::isCanonical)) throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
        val attributes = partRevisions.findAllById(revisionIds)
        val scopeParts = parts.findAllById(partIds + attributes.map { it.partId }).filter { it.scopeId == scopeId }.associateBy { it.id }
        if (!scopeParts.keys.containsAll(partIds)) throw PlmException.notFound("자품목을 찾을 수 없습니다.")
        if (attributes.size != revisionIds.size || attributes.any { it.partId !in scopeParts }) {
            throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
        }
        val childBomRevisions = if (bomRevisionIds.isEmpty()) emptyList() else bomRevisions.findAllInScopeByIds(scopeId, bomRevisionIds)
        if (childBomRevisions.size != bomRevisionIds.size) throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
        return LineReferences(
            parts = scopeParts,
            partRevisions = attributes.associateBy { it.id },
            bomRevisions = childBomRevisions.associateBy { it.id },
            boms = boms.findAllById(childBomRevisions.map { it.bomId }.toSet()).filter { it.scopeId == scopeId }.associateBy { it.id },
        )
    }

    /** 앞 행의 오류를 먼저 보고한다. 참조는 [BomDraft.references]에서만 찾고 DB를 읽지 않는다. */
    internal fun validateLines(scopeId: String, inputs: List<BomLineInput>, draft: BomDraft): List<ValidatedLine> {
        val existingKeys = draft.existing.keys
        val seenKeys = mutableSetOf<String>()
        return inputs.mapIndexed { index, input ->
            val prefix = "lines[$index]"
            input.lineKey?.let { requireLineKey(it, "$prefix.lineKey", existingKeys, seenKeys) }
            if (input.sortNo < 0) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "$prefix.sortNo", "정렬 번호는 0 이상입니다.")
            }
            val quantity = PdmQuantity.parse(input.quantity, "$prefix.quantity")
            val unit = normalizeUnit(input.unit, "$prefix.unit")
            val note = normalizeNote(input.note, "$prefix.note")
            val childPart = requireChildPart(scopeId, input, prefix, draft.references)
            input.childBomRevisionId?.let { requireChildBom(scopeId, it, childPart, input.childPartRevisionId, prefix, draft) }
            ValidatedLine(input.lineKey, input.sortNo, childPart, input.childPartRevisionId, input.childBomRevisionId, quantity, unit, note)
        }
    }

    internal fun normalizeUnit(raw: String, field: String): String {
        val unit = raw.trim()
        if (unit.isEmpty() || unit.length > 16) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, field, "단위는 1~16자입니다.")
        return unit
    }

    internal fun normalizeNote(raw: String?, field: String): String? {
        val note = raw?.trim()?.takeIf { it.isNotEmpty() }
        if ((note?.length ?: 0) > 1000) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, field, "비고는 1000자 이하입니다.")
        return note
    }

    /** 라인 키는 서버가 발급한 현재 개정의 키만 받는다. [seenKeys]에 더해 가며 요청 안의 중복을 찾는다. */
    private fun requireLineKey(lineKey: String, field: String, existingKeys: Set<String>, seenKeys: MutableSet<String>) {
        if (lineKey.isBlank() || lineKey.length > 36) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, "라인 키는 1~36자입니다.")
        }
        if (!seenKeys.add(lineKey)) throw PlmException.invalidInput(ViolationCode.DUPLICATE_VALUE, field, "라인 키가 중복됐습니다.")
        if (lineKey !in existingKeys) throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, field, "현재 개정에 없는 라인 키입니다.")
    }

    private fun requireChildPart(scopeId: String, input: BomLineInput, prefix: String, references: LineReferences): PdmPart {
        val childPart = references.parts[input.childPartId]?.takeIf { it.scopeId == scopeId }
            ?: throw PlmException.notFound("자품목을 찾을 수 없습니다.")
        val childAttributes = references.partRevisions[input.childPartRevisionId]?.takeIf { references.parts[it.partId]?.scopeId == scopeId }
            ?: throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
        if (childAttributes.partId != childPart.id) {
            throw mismatch("$prefix.childPartRevisionId", "자품목 개정이 자품목에 속하지 않습니다.")
        }
        return childPart
    }

    /** MBOM은 MBOM과 EBOM을 모두 고정할 수 있다. 그 EBOM이 발행됐는지는 [MbomService]가 본다. */
    private fun requireChildBom(
        scopeId: String,
        childBomRevisionId: String,
        childPart: PdmPart,
        childPartRevisionId: String,
        prefix: String,
        draft: BomDraft,
    ) {
        val childBomRevision = draft.references.bomRevisions[childBomRevisionId]
            ?: throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
        val childBom = draft.references.boms[childBomRevision.bomId]?.takeIf { it.scopeId == scopeId }
            ?: throw PlmException.notFound("하위 BOM 개정을 찾을 수 없습니다.")
        if (draft.bom.usage == BomUsage.EBOM && childBom.usage != BomUsage.EBOM) throw mismatch("$prefix.childBomRevisionId", "EBOM의 하위로는 EBOM만 고정할 수 있습니다.")
        if (childBomRevision.rootPartId != childPart.id || childBomRevision.rootPartRevisionId != childPartRevisionId) {
            throw mismatch("$prefix.childBomRevisionId", "하위 BOM의 루트 개정과 자품목 개정이 다릅니다.")
        }
    }

    private fun requireAcyclic(
        scopeId: String,
        rootPartId: String,
        proposed: List<ValidatedLine>,
        excludeRevisionId: String,
    ) {
        val lines = proposed.map { ProposedLine(it.childPart.id, it.childBomRevisionId) }
        val violations = findCycles(scopeId, listOf(ProposedBom(rootPartId, excludeRevisionId, lines))).single().map { index ->
            Violation(
                ViolationCode.COMPONENT_CYCLE,
                "품목 순환을 만들 수 없습니다.",
                "lines[$index].childPartId",
                proposed[index].childPart.id,
            )
        }
        if (violations.isNotEmpty()) throw PlmException(ErrorCode.BOM_CYCLE, "BOM에 직접·간접 순환을 만들 수 없습니다.", violations)
    }

    /**
     * 저장하려는 EBOM마다 품목 순환을 만드는 라인의 순번을 찾는다. 기존 연결은 저장하려는 EBOM의 수와 관계없이 한 번만 읽는다.
     *
     * MBOM은 보지 않는다. 비교 대상은 각 EBOM의 최신 개정, 발행된 개정, 그리고 이들이 하위로 고정한 개정이다.
     * 저장하려는 개정은 저장된 라인 대신 [proposed]의 라인으로 본다.
     *
     * 새 반복으로 대체됐고 아무도 고정하지 않은 미발행 개정은 고칠 수도 지울 수도 없으므로 새 구조를 막지 않는다.
     * 그래서 그런 개정 위에는 순환이 이미 있을 수 있다. 저장하려는 라인이 고정하면 루트로 돌아오지 않는 순환도 [BomPinnedCycles]가 찾는다.
     */
    internal fun findCycles(scopeId: String, proposed: List<ProposedBom>): List<List<Int>> {
        val adjacency = mutableMapOf<String, MutableSet<String>>()
        val loaded = mutableListOf<BomEdge>()
        fun connect(edges: List<BomEdge>) {
            loaded += edges
            edges.forEach { adjacency.getOrPut(it.rootPartId) { mutableSetOf() } += it.childPartId }
        }
        proposed.forEach { bom -> connect(bom.lines.map { BomEdge(bom.revisionId, bom.rootPartId, it.childPartId, it.childBomRevisionId) }) }
        val proposedIds = proposed.mapTo(mutableSetOf()) { it.revisionId }
        val visited = proposedIds.toMutableSet()
        val current = revisions.findLatestOrReleasedIds(ModuleCodes.PDM, PdmRefs.BOM, boms.findIdsByScopeId(scopeId, BomUsage.EBOM)) + proposedIds
        var pending = current + proposed.flatMap { bom -> bom.lines.mapNotNull { it.childBomRevisionId } }
        while (true) {
            pending = pending.filterTo(mutableSetOf()) { visited.add(it) }
            if (pending.isEmpty()) break
            val edges = lines.findEdges(pending)
            connect(edges)
            pending = edges.mapNotNullTo(mutableSetOf()) { it.childBomRevisionId }
        }

        fun reaches(childPartId: String, rootPartId: String): Boolean {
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

        val pinnedCycles = BomPinnedCycles(loaded, current)
        return proposed.map { bom ->
            bom.lines.indices.filter { index ->
                val line = bom.lines[index]
                reaches(line.childPartId, bom.rootPartId) ||
                    line.childBomRevisionId?.let { pinnedCycles.existsBelow(line.childPartId, it) } == true
            }
        }
    }

    /** 저장한 라인 순서대로 라인 키를 돌려준다. */
    internal fun applyLines(revisionId: String, existing: Map<String, PdmBomLine>, validated: List<ValidatedLine>): List<String> {
        val providedKeys = validated.mapNotNull { it.lineKey }.toSet()
        val savedKeys = validated.map { line ->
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
            key
        }
        existing.values.filter { it.lineKey !in providedKeys }.forEach { lines.delete(it) }
        return savedKeys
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
            lines = lineViewsOf(row.id, bom.usage),
            source = null,
            lineMappings = null,
            unmappedSourceLineKeys = null,
            unmappedLineKeys = null,
            quantityComparisons = null,
        )
    }

    /** [views]의 순서를 그대로 따른다. */
    internal fun summaries(views: List<PdmBomView>): List<BomSummary> {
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
                source = null,
            )
        }
    }

    /** 정렬 번호·라인 키 순의 표시용 라인. */
    private fun lineViewsOf(bomRevisionId: String, usage: BomUsage): List<BomLineView> {
        val rows = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(bomRevisionId)
        val views = toLineViews(rows, usage)
        return rows.map { views.getValue(it.id) }
    }

    /** @param usage 행을 가진 BOM의 용도. 여러 BOM의 행이 섞였으면 null이다. */
    internal fun toLineViews(rows: List<PdmBomLine>, usage: BomUsage?): Map<String, BomLineView> {
        if (rows.isEmpty()) return emptyMap()
        val partsById = parts.findAllById(rows.map { it.childPartId }.toSet()).associateBy { it.id }
        val revisionIds = rows.map { it.childPartRevisionId }.toSet()
        val attributes = partRevisions.findAllById(revisionIds).associateBy { it.id }
        val childBomRevisionIds = rows.mapNotNull { it.childBomRevisionId }.toSet()
        // 품목 개정과 하위 BOM 개정의 이름을 한 번에 읽는다.
        val coreRevisions = revisions.findAll(revisionIds + childBomRevisionIds)
        val childBomIds = if (childBomRevisionIds.isEmpty()) {
            emptyMap()
        } else {
            bomRevisions.findAllById(childBomRevisionIds).associate { it.id to it.bomId }
        }
        // EBOM의 하위는 언제나 EBOM이므로 용도를 읽지 않는다.
        val childUsages = when {
            usage == BomUsage.EBOM || childBomIds.isEmpty() -> emptyMap()
            else -> boms.findAllById(childBomIds.values.toSet()).associate { it.id to it.usage }
        }
        return rows.associate { row ->
            val part = partsById[row.childPartId] ?: throw PlmException.notFound("자품목을 찾을 수 없습니다.")
            val attribute = attributes[row.childPartRevisionId] ?: throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
            val core = coreRevisions[row.childPartRevisionId] ?: throw PlmException.notFound("자품목 개정을 찾을 수 없습니다.")
            val childBom = row.childBomRevisionId?.let { coreRevisions[it] }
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
                childBomUsage = childBomIds[row.childBomRevisionId]?.let { if (usage == BomUsage.EBOM) BomUsage.EBOM else childUsages[it] },
                quantity = PdmQuantity.format(row.quantity),
                unit = row.unit,
                note = row.note,
                childBomRevisionLabel = childBom?.revisionLabel,
                childBomIteration = childBom?.iteration,
            )
        }
    }

    private fun mismatch(field: String, message: String) = PlmException.invalidInput(ViolationCode.COMPONENT_MISMATCH, field, message)

    private fun revisionNotFound() = PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms")
class BomController(private val service: BomService, private val mboms: MbomService) {
    @GetMapping
    fun list(
        @PathVariable scopeId: String,
        @RequestParam(required = false) partId: String?,
        @RequestParam(defaultValue = "EBOM") usage: BomUsageFilter,
        actor: Actor,
    ) = mboms.list(scopeId, partId, usage, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@PathVariable scopeId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: BomCreate) =
        service.create(scopeId, actor, expected.value, input)

    @GetMapping("/{bomId}")
    fun get(@PathVariable scopeId: String, @PathVariable bomId: String, @RequestParam(required = false) revisionId: String?, actor: Actor) =
        mboms.get(scopeId, bomId, revisionId, actor)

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
    ) = mboms.createRevision(scopeId, bomId, actor, expected.value, input)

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
        @RequestParam(defaultValue = "EBOM") usage: BomUsageFilter,
        actor: Actor,
    ) = service.whereUsed(scopeId, partId, revisionId, actor, usage)
}
