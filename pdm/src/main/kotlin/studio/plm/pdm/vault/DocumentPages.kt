package studio.plm.pdm.vault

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
import studio.plm.pdm.api.DocumentView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmPageRequests
import studio.plm.pdm.api.PdmPageResponse
import studio.plm.pdm.api.PdmRefs
import java.util.Locale

/**
 * 문서 검색 조건. LIKE는 MySQL 기본 collation에서 악센트를 무시하고 %·_를 특수 문자로 읽는다. replace는 글자를 그대로
 * 비교하므로 지운 뒤 길이가 달라졌는지로 부분 일치를 판정해 전체 목록의 contains와 맞춘다.
 */
private const val DOCUMENT_PAGE_FILTER = """
        from PdmDocument d
        where d.scopeId = :scopeId
          and (
            :needle = ''
            or length(replace(lower(d.number), :needle, '')) <> length(lower(d.number))
            or length(replace(lower(d.title), :needle, '')) <> length(lower(d.title))
          )"""

/** 문서 쪽 조회 전용. 번호가 같을 수 없지만 순서가 흔들리지 않게 ID까지 정렬한다. */
interface DocumentPageRepository : Repository<PdmDocument, String> {
    @Query(
        value = "select d $DOCUMENT_PAGE_FILTER order by d.number, d.id",
        countQuery = "select count(d.id) $DOCUMENT_PAGE_FILTER",
    )
    fun findPage(scopeId: String, needle: String, pageable: Pageable): Page<PdmDocument>
}

/** 문서 목록의 한 쪽만 읽는다. 전체 목록은 [DocumentService.list]에 그대로 있다. */
@Service
class DocumentPageService(
    private val access: PdmAccess,
    private val pages: DocumentPageRepository,
    private val checkouts: PdmDocumentCheckoutRepository,
    private val revisions: RevisionService,
    private val documents: DocumentService,
) {
    /** 버전·건수·항목·체크아웃이 한 스냅샷에서 나오도록 REPEATABLE READ로 읽는다. */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun list(scopeId: String, query: String?, page: Int, size: Int, actor: Actor): PdmPageResponse<DocumentView> {
        val request = PdmPageRequests.of(page, size)
        val scope = access.requireRead(scopeId, actor)
        val found = pages.findPage(scopeId, query?.trim()?.lowercase(Locale.ROOT).orEmpty(), request)
        val ids = found.content.map { it.id }
        val latest = revisions.findLatest(ModuleCodes.PDM, PdmRefs.DOCUMENT, ids)
        val open = if (ids.isEmpty()) emptyMap() else checkouts.findAllByDocumentIdIn(ids).associateBy { it.documentId }
        val items = found.content.map { doc ->
            val revision = checkNotNull(latest[doc.id]) { "문서 개정이 없습니다: ${doc.id}" }
            documents.documentView(doc, revision, revision, open[doc.id])
        }
        return PdmPageResponse.of(scope.version, found, items)
    }
}

/** `page`가 있는 요청만 받는다. 없는 요청은 [DocumentController.list]가 전체 목록으로 답한다. */
@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/documents")
class DocumentPageController(private val service: DocumentPageService) {
    @GetMapping(params = ["page"])
    fun list(
        @PathVariable scopeId: String,
        @RequestParam(required = false) q: String?,
        @RequestParam page: Int,
        @RequestParam(defaultValue = "${PdmPageRequests.DEFAULT_SIZE}") size: Int,
        actor: Actor,
    ) = service.list(scopeId, q, page, size, actor)
}
