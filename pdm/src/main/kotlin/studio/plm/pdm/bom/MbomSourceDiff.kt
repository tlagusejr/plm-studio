package studio.plm.pdm.bom

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pdm.api.MbomSourceDiff
import studio.plm.pdm.api.MbomSourceDiffEntry
import studio.plm.pdm.api.MbomSourceDiffStatus
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmRefs

/**
 * MBOM이 고정한 원본 EBOM 개정과 같은 EBOM의 다른 발행 개정을 비교한다. 읽기만 하며 MBOM과 원본, 대응을 바꾸지 않는다.
 *
 * 행 차이의 규칙은 개정 비교([BomService.lineChanges])와 같다. 대응은 원본 라인 키 하나에 MBOM 행이 여럿이거나 없을 수 있다.
 */
@Service
class MbomSourceDiffService(
    private val access: PdmAccess,
    private val service: BomService,
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val issuedSources: IssuedMbomSources,
    private val maps: PdmMbomLineMapRepository,
    private val revisions: RevisionService,
    private val properties: PdmBomProperties,
) {
    /**
     * @param mbomRevisionId 생략하면 MBOM의 최신 개정이다.
     * @param targetRevisionId 생략하면 원본 EBOM의 최신 발행 개정이다.
     */
    @Transactional(readOnly = true)
    fun diff(
        scopeId: String,
        bomId: String,
        mbomRevisionId: String?,
        targetRevisionId: String?,
        actor: Actor,
    ): PdmItemResponse<MbomSourceDiff> {
        val scope = access.requireRead(scopeId, actor)
        val mbom = EntityIds.findCanonical(bomId) { boms.findByIdAndScopeId(it, scopeId) }
            ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")
        val row = requireMbomRow(mbom.id, mbomRevisionId)
        val source = issuedSources.sourceView(scopeId, row.id) ?: throw sourceNotFound()
        val ebomId = source.ebomBomId
        val latest = revisions.findLatestReleased(ModuleCodes.PDM, PdmRefs.BOM, listOf(ebomId))[ebomId] ?: throw sourceNotFound()
        val selected = targetRevisionId ?: latest.id
        if (!EntityIds.isCanonical(selected)) throw sourceNotFound()
        val target = issuedSources.releasedDesign(scopeId, ebomId, selected)
            ?: if (targetRevisionId == null) throw sourceNotFound() else rejectTarget(scopeId, ebomId, selected)

        val entries = if (target.ebomRevisionId == source.ebomRevisionId) {
            if (latest.id != source.ebomRevisionId) {
                throw invalidTarget(ViolationCode.OUT_OF_RANGE, "원본이 아닌 다른 발행 개정을 골라야 합니다.")
            }
            null
        } else {
            entries(row.id, source.ebomRevisionId, target.ebomRevisionId)
        }
        val status = when {
            entries == null -> MbomSourceDiffStatus.NO_NEW_REVISION
            entries.isEmpty() -> MbomSourceDiffStatus.NO_CHANGE
            else -> MbomSourceDiffStatus.CHANGES
        }
        // A root revision change is independent of the direct row diff.
        val sourceRow = bomRevisions.findByIdAndBomId(source.ebomRevisionId, ebomId) ?: throw sourceNotFound()
        val targetRow = bomRevisions.findByIdAndBomId(target.ebomRevisionId, ebomId) ?: throw sourceNotFound()
        return PdmItemResponse(
            scope.version,
            MbomSourceDiff(
                mbom.id, row.id, source, target, status, entries.orEmpty(),
                sourceRow.rootPartRevisionId, targetRow.rootPartRevisionId,
                properties.draftSourceCorrectionEnabled,
            ),
        )
    }

    private fun entries(mbomRevisionId: String, sourceRevisionId: String, targetRevisionId: String): List<MbomSourceDiffEntry> {
        val changes = service.lineChanges(listOf(sourceRevisionId to targetRevisionId)).getValue(targetRevisionId)
        if (changes.isEmpty()) return emptyList()
        val order = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(mbomRevisionId)
            .withIndex().associate { (index, line) -> line.lineKey to index }
        val mapped = maps.findAllByIdMbomRevisionId(mbomRevisionId).groupBy({ it.id.ebomLineKey }, { it.id.mbomLineKey })
        return changes
            .sortedWith(compareBy({ (it.after ?: it.before)!!.sortNo }, { it.lineKey }))
            .map { change ->
                val lineKeys = mapped[change.lineKey].orEmpty().sortedBy { order[it] }
                MbomSourceDiffEntry(change.lineKey, change.kinds, change.before, change.after, lineKeys)
            }
    }

    private fun requireMbomRow(bomId: String, revisionId: String?): PdmBomRevision {
        val selected = if (revisionId == null) {
            revisions.findLatest(PdmRefs.ref(PdmRefs.BOM, bomId))?.id
        } else {
            revisionId.takeIf(EntityIds::isCanonical)
        }
        return selected?.let { bomRevisions.findByIdAndBomId(it, bomId) } ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
    }

    /** 없거나 다른 범위의 개정은 404, 이 범위에서 보이지만 비교할 수 없는 개정은 400이다. */
    private fun rejectTarget(scopeId: String, ebomId: String, revisionId: String): Nothing {
        val row = bomRevisions.findAllInScopeByIds(scopeId, setOf(revisionId)).singleOrNull()
            ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        if (row.bomId != ebomId) throw invalidTarget(ViolationCode.COMPONENT_MISMATCH, "원본과 같은 EBOM의 개정만 비교할 수 있습니다.")
        val core = revisions.find(row.id) ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
        if (core.lifecycleState != LifecycleState.RELEASED) {
            throw invalidTarget(ViolationCode.COMPONENT_NOT_RELEASED, "발행된 EBOM 개정만 비교할 수 있습니다.")
        }
        throw sourceNotFound()
    }

    private fun sourceNotFound() = PlmException.notFound("MBOM의 원본 EBOM 개정을 찾을 수 없습니다.")

    private fun invalidTarget(code: ViolationCode, message: String) = PlmException.invalidInput(code, "targetEbomRevisionId", message)
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms/{bomId}/source-diff")
class MbomSourceDiffController(private val service: MbomSourceDiffService) {
    @GetMapping
    fun diff(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        @RequestParam(required = false) mbomRevisionId: String?,
        @RequestParam(required = false) targetEbomRevisionId: String?,
        actor: Actor,
    ) = service.diff(scopeId, bomId, mbomRevisionId, targetEbomRevisionId, actor)
}
