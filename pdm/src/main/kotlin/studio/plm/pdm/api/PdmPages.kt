package studio.plm.pdm.api

import org.springframework.data.domain.Page
import org.springframework.data.domain.PageRequest
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode

/**
 * 범위 내부 목록의 한 쪽. `page`를 보낸 요청에만 쓰고, 보내지 않으면 전체 목록([PdmItemsResponse])을 그대로 돌려준다.
 *
 * 한 응답의 항목·건수·scopeVersion은 같은 스냅샷이다. 쪽마다 scopeVersion이 다르면 그사이 범위가 바뀐 것이므로 합치지 않는다.
 */
data class PdmPageResponse<T>(
    val scopeVersion: Long,
    val items: List<T>,
    /** 0부터 센다. */
    val page: Int,
    val size: Int,
    val totalItems: Long,
    val totalPages: Int,
) {
    companion object {
        fun <T> of(scopeVersion: Long, source: Page<*>, items: List<T>) =
            PdmPageResponse(scopeVersion, items, source.number, source.size, source.totalElements, source.totalPages)
    }
}

/**
 * 이어 보는 목록의 한 묶음. 전체 건수를 세지 않으므로 [hasNext]로 뒤가 더 있는지만 알려 준다.
 *
 * 다음 묶음은 [items]의 마지막 항목부터 잇는다. 묶음마다 scopeVersion이 다르면 처음부터 다시 본다.
 */
data class PdmSliceResponse<T>(val scopeVersion: Long, val items: List<T>, val hasNext: Boolean)

/** 쪽 요청 규칙. 어긋나면 조용히 줄이지 않고 400으로 거절한다. */
object PdmPageRequests {
    const val DEFAULT_SIZE = 50
    const val MAX_SIZE = 200

    /** 시작 행이 Int를 넘지 않는 상한. */
    const val MAX_PAGE = 1_000_000

    fun of(page: Int, size: Int): PageRequest {
        val violations = buildList {
            if (page !in 0..MAX_PAGE) add(Violation(ViolationCode.OUT_OF_RANGE, "쪽 번호는 0~${MAX_PAGE}입니다.", "page"))
            if (size !in 1..MAX_SIZE) add(Violation(ViolationCode.OUT_OF_RANGE, "쪽 크기는 1~${MAX_SIZE}입니다.", "size"))
        }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("목록 쪽 정보를 확인하세요.", *violations.toTypedArray())
        return PageRequest.of(page, size)
    }
}
