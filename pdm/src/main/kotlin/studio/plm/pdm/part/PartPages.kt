package studio.plm.pdm.part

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
import studio.plm.core.common.ModuleCodes
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PartView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmPageRequests
import studio.plm.pdm.api.PdmPageResponse
import studio.plm.pdm.api.PdmRefs
import java.util.Locale

/**
 * 최신 개정이 있는 품목과 그 검색 조건. 전체 목록과 같은 대상이다.
 *
 * LIKE는 MySQL 기본 collation에서 악센트를 무시하고 %·_를 특수 문자로 읽는다. replace는 글자를 그대로 비교하므로
 * 지운 뒤 길이가 달라졌는지로 부분 일치를 판정해 전체 목록의 contains와 맞춘다.
 */
private const val PART_PAGE_FILTER = """
        from PdmPart p, CoreRevision r, PdmPartRevision a
        where p.scopeId = :scopeId
          and r.ownerModule = 'PDM' and r.ownerType = 'PART' and r.ownerId = p.id
          and r.sequenceNo = (
            select max(x.sequenceNo) from CoreRevision x
            where x.ownerModule = r.ownerModule and x.ownerType = r.ownerType and x.ownerId = r.ownerId
          )
          and a.id = r.id
          and (
            :needle = ''
            or length(replace(lower(p.number), :needle, '')) <> length(lower(p.number))
            or length(replace(lower(a.name), :needle, '')) <> length(lower(a.name))
          )"""

/** 품목 쪽 조회 전용. 번호가 같을 수 없지만 순서가 흔들리지 않게 ID까지 정렬한다. */
interface PartPageRepository : Repository<PdmPart, String> {
    @Query(
        value = "select p $PART_PAGE_FILTER order by p.number, p.id",
        countQuery = "select count(p.id) $PART_PAGE_FILTER",
    )
    fun findPage(scopeId: String, needle: String, pageable: Pageable): Page<PdmPart>
}

/** 품목 목록의 한 쪽만 읽는다. 전체 목록은 [PartService.list]에 그대로 있다. */
@Service
class PartPageService(
    private val access: PdmAccess,
    private val pages: PartPageRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
    private val parts: PartService,
) {
    /** 버전·건수·항목이 한 스냅샷에서 나오도록 REPEATABLE READ로 읽는다. */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun list(scopeId: String, query: String?, page: Int, size: Int, actor: Actor): PdmPageResponse<PartView> {
        val request = PdmPageRequests.of(page, size)
        val scope = access.requireRead(scopeId, actor)
        val found = pages.findPage(scopeId, query?.trim()?.lowercase(Locale.ROOT).orEmpty(), request)
        val latest = revisions.findLatest(ModuleCodes.PDM, PdmRefs.PART, found.content.map { it.id })
        val attributes = partRevisions.findAllById(latest.values.map { it.id }).associateBy { it.id }
        val items = found.content.map { part ->
            val revision = checkNotNull(latest[part.id]) { "품목 개정이 없습니다: ${part.id}" }
            val row = checkNotNull(attributes[revision.id]) { "품목 개정 속성이 없습니다: ${revision.id}" }
            with(parts) { part.view(row, revision, revision.id) }
        }
        return PdmPageResponse.of(scope.version, found, items)
    }
}

/** `page`가 있는 요청만 받는다. 없는 요청은 [PartController.list]가 전체 목록으로 답한다. */
@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/parts")
class PartPageController(private val service: PartPageService) {
    @GetMapping(params = ["page"])
    fun list(
        @PathVariable scopeId: String,
        @RequestParam(required = false) q: String?,
        @RequestParam page: Int,
        @RequestParam(defaultValue = "${PdmPageRequests.DEFAULT_SIZE}") size: Int,
        actor: Actor,
    ) = service.list(scopeId, q, page, size, actor)
}
