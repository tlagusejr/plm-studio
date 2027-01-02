package studio.plm.pdm.bom

import org.springframework.data.domain.Page
import org.springframework.data.domain.Pageable
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.Repository
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.user.Actor
import studio.plm.pdm.api.BomSummary
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.BomUsageFilter
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmPageRequests
import studio.plm.pdm.api.PdmPageResponse
import java.util.Locale

/**
 * 전체 목록이 보여 주는 BOM과 그 검색 조건. 최신 개정이나 루트 품목 정보가 없는 BOM은 [BomService.summaries]처럼 빠진다.
 *
 * 검색 대상은 루트 품번, 최신 개정이 고정한 루트 품목 이름, BOM ID다. replace를 쓰는 이유는 품목 쪽 조회와 같다.
 */
private const val BOM_PAGE_FILTER = """
        from PdmBomView b, CoreRevision r, PdmBomRevision v, PdmPart p, PdmPartRevision a
        where b.scopeId = :scopeId and b.usage in :usages and (:partId = '' or b.rootPartId = :partId)
          and r.ownerModule = 'PDM' and r.ownerType = 'BOM' and r.ownerId = b.id
          and r.sequenceNo = (
            select max(x.sequenceNo) from CoreRevision x
            where x.ownerModule = r.ownerModule and x.ownerType = r.ownerType and x.ownerId = r.ownerId
          )
          and v.id = r.id and p.id = b.rootPartId and a.id = v.rootPartRevisionId
          and (
            :needle = ''
            or length(replace(lower(p.number), :needle, '')) <> length(lower(p.number))
            or length(replace(lower(a.name), :needle, '')) <> length(lower(a.name))
            or length(replace(lower(b.id), :needle, '')) <> length(lower(b.id))
          )"""

/** BOM 쪽 조회 전용. 한 품목에 EBOM과 MBOM이 함께 있으므로 ID까지 정렬한다. */
interface BomPageRepository : Repository<PdmBomView, String> {
    @Query(
        value = "select b $BOM_PAGE_FILTER order by p.number, b.id",
        countQuery = "select count(b.id) $BOM_PAGE_FILTER",
    )
    fun findPage(scopeId: String, usages: Collection<BomUsage>, partId: String, needle: String, pageable: Pageable): Page<PdmBomView>
}

/** BOM 목록의 한 쪽만 읽는다. 전체 목록은 [MbomService.list]에 그대로 있다. */
@Service
class BomPageService(
    private val access: PdmAccess,
    private val pages: BomPageRepository,
    private val boms: BomService,
    private val issuedSources: IssuedMbomSources,
) {
    /** 버전·건수·항목이 한 스냅샷에서 나오도록 REPEATABLE READ로 읽는다. */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun list(
        scopeId: String,
        partId: String?,
        usage: BomUsageFilter,
        query: String?,
        page: Int,
        size: Int,
        actor: Actor,
    ): PdmPageResponse<BomSummary> {
        val request = PdmPageRequests.of(page, size)
        val scope = access.requireRead(scopeId, actor)
        if (partId != null) boms.requirePart(scopeId, partId, "품목을 찾을 수 없습니다.")
        val needle = query?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val found = pages.findPage(scopeId, BomUsage.entries.filter(usage::accepts), partId.orEmpty(), needle, request)
        val summaries = boms.summaries(found.content).associateBy { it.id }
        val sources = issuedSources.sourceViews(
            scopeId,
            summaries.values.filter { it.usage == BomUsage.MBOM }.map { it.revision.revisionId },
        )
        // 쪽 안의 순서도 쪽을 나눈 DB 순서를 따른다.
        val items = found.content.map { view ->
            val item = checkNotNull(summaries[view.id]) { "BOM 요약을 만들 수 없습니다: ${view.id}" }
            sources[item.revision.revisionId]?.let { item.copy(source = it) } ?: item
        }
        return PdmPageResponse.of(scope.version, found, items)
    }
}

/** `page`가 있는 요청만 받는다. 없는 요청은 [BomController.list]가 전체 목록으로 답한다. */
@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms")
class BomPageController(private val service: BomPageService) {
    @GetMapping(params = ["page"])
    fun list(
        @PathVariable scopeId: String,
        @RequestParam(required = false) partId: String?,
        @RequestParam(defaultValue = "EBOM") usage: BomUsageFilter,
        @RequestParam(required = false) q: String?,
        @RequestParam page: Int,
        @RequestParam(defaultValue = "${PdmPageRequests.DEFAULT_SIZE}") size: Int,
        actor: Actor,
    ) = service.list(scopeId, partId, usage, q, page, size, actor)
}
