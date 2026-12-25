package studio.plm.pdm.bom

import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PathVariable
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
import studio.plm.pdm.api.BomSummary
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.BomUsageFilter
import studio.plm.pdm.api.MbomCreate
import studio.plm.pdm.api.MbomLineMapping
import studio.plm.pdm.api.MbomQuantityComparison
import studio.plm.pdm.api.MbomQuantityState
import studio.plm.pdm.api.MbomSourceView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmItemsResponse
import studio.plm.pdm.api.PdmQuantity
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.part.PdmPartRepository
import studio.plm.pdm.shared.displayLabel
import java.math.BigDecimal
import java.util.UUID

/** 발행된 EBOM 개정을 원본으로 고정한 MBOM의 생성과, BOM 목록·상세에 더하는 원본 정보. */
@Service
class MbomService(
    private val access: PdmAccess,
    private val service: BomService,
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val sources: PdmMbomSourceRepository,
    private val maps: PdmMbomLineMapRepository,
    private val parts: PdmPartRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
) {
    private val structure = MbomStructure(boms, bomRevisions, lines, sources, revisions)

    @Transactional(readOnly = true)
    fun list(scopeId: String, partId: String?, usage: BomUsageFilter, actor: Actor): PdmItemsResponse<BomSummary> {
        val found = service.list(scopeId, partId, actor, usage)
        val views = sourceViews(found.items.filter { it.usage == BomUsage.MBOM }.map { it.revision.revisionId })
        return found.copy(items = found.items.map { item -> views[item.revision.revisionId]?.let { item.copy(source = it) } ?: item })
    }

    @Transactional(readOnly = true)
    fun get(scopeId: String, bomId: String, revisionId: String?, actor: Actor): PdmItemResponse<BomDetail> {
        val found = service.get(scopeId, bomId, revisionId, actor)
        return if (found.item.usage == BomUsage.MBOM) found.copy(item = withSource(found.item)) else found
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

        val rootPart = parts.findByIdAndScopeId(ebom.rootPartId, scopeId) ?: throw PlmException.notFound("루트 품목을 찾을 수 없습니다.")
        val bom = boms.saveAndFlush(PdmBomView(scopeId, rootPart.id, BomUsage.MBOM, actor.userId))
        val owner = PdmRefs.ref(PdmRefs.BOM, bom.id)
        val revision = revisions.create(CreateRevisionCommand(owner, PdmRefs.scope(scopeId), null, null, actor, RevisionChange.NEW_REVISION))
        bomRevisions.saveAndFlush(PdmBomRevision(revision.id, bom.id, rootPart.id, source.rootPartRevisionId))
        val copies = sourceLines.associateWith { it.copyTo(revision.id) }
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

    private fun PdmBomLine.copyTo(revisionId: String) = PdmBomLine(
        bomRevisionId = revisionId,
        lineKey = UUID.randomUUID().toString(),
        sortNo = sortNo,
        childPartId = childPartId,
        childPartRevisionId = childPartRevisionId,
        childBomRevisionId = childBomRevisionId,
        quantity = quantity,
        unit = unit,
        note = note,
    )

    /** MBOM 개정 ID → 원본. */
    private fun sourceViews(revisionIds: List<String>): Map<String, MbomSourceView> {
        if (revisionIds.isEmpty()) return emptyMap()
        val found = sources.findAllById(revisionIds)
        val rows = bomRevisions.findAllById(found.map { it.ebomRevisionId }.toSet()).associateBy { it.id }
        val cores = revisions.findAll(rows.keys)
        return found.mapNotNull { source ->
            val row = rows[source.ebomRevisionId] ?: return@mapNotNull null
            val core = cores[source.ebomRevisionId] ?: return@mapNotNull null
            source.mbomRevisionId to MbomSourceView(row.bomId, row.id, core.revisionLabel, core.iteration)
        }.toMap()
    }

    private fun withSource(detail: BomDetail): BomDetail {
        val revisionId = detail.revision.revisionId
        val source = sourceViews(listOf(revisionId))[revisionId] ?: return detail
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
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms/mbom")
class MbomController(private val service: MbomService) {
    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@PathVariable scopeId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: MbomCreate) =
        service.create(scopeId, actor, expected.value, input)
}
