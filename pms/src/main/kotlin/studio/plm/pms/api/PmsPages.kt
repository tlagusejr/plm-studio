package studio.plm.pms.api

import org.springframework.data.domain.PageRequest
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode

/** 프로젝트별 건수. 0건인 프로젝트는 결과에 없다. */
data class ProjectCount(val projectId: String, val count: Long)

/** 쪽 요청 규칙. 어긋나면 조용히 줄이지 않고 400으로 거절한다. */
object PmsPageRequests {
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
