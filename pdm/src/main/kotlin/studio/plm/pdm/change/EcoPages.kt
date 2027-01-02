package studio.plm.pdm.change

import jakarta.persistence.EntityManager
import org.springframework.data.domain.Limit
import org.springframework.data.domain.PageImpl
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
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcoStatus
import studio.plm.pdm.api.EcoView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmPageRequests
import studio.plm.pdm.api.PdmPageResponse
import studio.plm.pdm.api.PdmSliceResponse

/** 쪽을 나누는 데 필요한 값만 담은 ECO 한 줄. */
data class EcoPageRow(val id: String, val number: String, val status: EcoStatus)

interface EcoPageRepository : Repository<PdmEco, String> {
    /** [after] 다음 번호부터. 번호는 범위 안에서 유일하므로 순서와 이어 읽는 위치가 하나로 정해진다. */
    @Query(
        """
        select new studio.plm.pdm.change.EcoPageRow(e.id, e.number, e.status)
        from PdmEco e where e.scopeId = :scopeId and e.number > :after order by e.number
        """,
    )
    fun findRowsAfter(scopeId: String, after: String, limit: Limit): List<EcoPageRow>
}

/** ECO 목록의 한 쪽만 만든다. 전체 목록은 [EcoService.list]에 그대로 있다. */
@Service
class EcoPageService(
    private val access: PdmAccess,
    private val pages: EcoPageRepository,
    private val ecos: PdmEcoRepository,
    private val items: PdmEcoItemRepository,
    private val views: EcoViews,
    private val em: EntityManager,
) {
    /**
     * 버전·건수·항목이 한 스냅샷에서 나오도록 REPEATABLE READ로 읽는다.
     *
     * 감추는 발행 ECO는 건수에도 넣지 않는다. 판단은 [EcoViews.visibleIssued]만 하므로 범위의 ECO를 [BATCH]건씩 훑으며
     * 보이는 것을 세고, 응답에 담을 쪽의 ID만 남긴다. 상세 값은 그 쪽만 읽는다.
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun list(scopeId: String, page: Int, size: Int, actor: Actor): PdmPageResponse<EcoView> {
        val request = PdmPageRequests.of(page, size)
        val scopeVersion = access.requireRead(scopeId, actor).version
        val ids = mutableListOf<String>()
        var visible = 0L
        var after = ""
        do {
            val rows = pages.findRowsAfter(scopeId, after, Limit.of(BATCH))
            visibleOf(scopeId, rows).forEach { row ->
                if (visible >= request.offset && ids.size < request.pageSize) ids += row.id
                visible++
            }
            rows.lastOrNull()?.let { after = it.number }
        } while (rows.size == BATCH)
        return PdmPageResponse.of(scopeVersion, PageImpl(ids, request, visible), viewsOf(scopeId, ids))
    }

    /**
     * [after] 번호 다음의 보이는 ECO를 최대 [size]건 준다. 건수를 세지 않으므로 뒤의 발행 ECO는 읽지 않는다.
     *
     * 한 건을 더 찾아 다음이 있는지 정하고 바로 멈춘다. 감춘 ECO가 끼어 모자랄 때만 같은 크기의 묶음을 더 읽으며,
     * 감춘 것이 있었다는 사실은 알리지 않는다.
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun slice(scopeId: String, after: String, size: Int, actor: Actor): PdmSliceResponse<EcoView> {
        val limit = PdmPageRequests.of(0, size).pageSize
        if (after.length > MAX_NUMBER) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "after", "ECO 번호는 ${MAX_NUMBER}자 이하입니다.")
        val scopeVersion = access.requireRead(scopeId, actor).version
        val batch = limit + 1
        val ids = mutableListOf<String>()
        var position = after
        do {
            val rows = pages.findRowsAfter(scopeId, position, Limit.of(batch))
            ids += visibleOf(scopeId, rows).map { it.id }
            rows.lastOrNull()?.let { position = it.number }
        } while (ids.size <= limit && rows.size == batch)
        return PdmSliceResponse(scopeVersion, viewsOf(scopeId, ids.take(limit)), hasNext = ids.size > limit)
    }

    /** [rows]에서 보여 줄 것만 순서대로. 읽기 전용이므로 확인이 끝난 엔티티는 놓아 묶음이 늘어도 메모리가 늘지 않게 한다. */
    private fun visibleOf(scopeId: String, rows: List<EcoPageRow>): List<EcoPageRow> {
        val issued = rows.filter { it.status == EcoStatus.RELEASED }.map { it.id }.toSet()
        val shown = views.visibleIssued(scopeId, issued, itemsOf(issued))
        em.clear()
        return rows.filter { it.id !in issued || it.id in shown }
    }

    /** [ids]의 순서를 지킨 상세 값. */
    private fun viewsOf(scopeId: String, ids: List<String>): List<EcoView> {
        val order = ids.withIndex().associate { (index, id) -> id to index }
        val found = ecos.findAllById(ids).sortedBy { order.getValue(it.id) }
        return views.ecoViews(scopeId, found, itemsOf(ids))
    }

    private fun itemsOf(ecoIds: Collection<String>): List<PdmEcoItem> =
        if (ecoIds.isEmpty()) emptyList() else items.findAllByEcoIdInOrderBySortNoAscIdAsc(ecoIds)

    companion object {
        /** 건수를 셀 때 한 번에 확인하는 ECO 수. */
        const val BATCH = 200

        /** ECO 번호 열의 길이. */
        const val MAX_NUMBER = 64
    }
}

/** `page`나 `after`가 있는 요청만 받는다. 둘 다 있으면 `page`를 따르고, 없으면 [EcoController.list]가 전체 목록으로 답한다. */
@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/ecos")
class EcoPageController(private val service: EcoPageService) {
    @GetMapping(params = ["page"])
    fun list(
        @PathVariable scopeId: String,
        @RequestParam page: Int,
        @RequestParam(defaultValue = "${PdmPageRequests.DEFAULT_SIZE}") size: Int,
        actor: Actor,
    ) = service.list(scopeId, page, size, actor)

    /** `after`가 비어 있으면 처음부터다. */
    @GetMapping(params = ["after", "!page"])
    fun slice(
        @PathVariable scopeId: String,
        @RequestParam after: String,
        @RequestParam(defaultValue = "${PdmPageRequests.DEFAULT_SIZE}") size: Int,
        actor: Actor,
    ) = service.slice(scopeId, after, size, actor)
}
