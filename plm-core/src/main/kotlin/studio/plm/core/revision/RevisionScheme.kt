package studio.plm.core.revision

/** 사용자에게 보이는 리비전 번호. PMS는 (v1,1), PDM은 (A,2)처럼 모듈마다 체계가 다르다. */
data class RevisionNumber(val label: String, val iteration: Int) {
    init {
        require(label.isNotBlank() && label.length <= 32) { "revisionLabel은 1~32자입니다." }
        require(iteration > 0) { "iteration은 양수입니다." }
    }
}

enum class RevisionChange {
    /** 새 라벨. 예: v1 → v2, A.2 → B.1 */
    NEW_REVISION,

    /** 같은 라벨의 다음 이터레이션. 예: A.1 → A.2 */
    NEW_ITERATION,
}

/** 모듈별 다음 번호 규칙. 모듈당 정확히 하나를 빈으로 등록한다. */
interface RevisionScheme {
    val module: String

    /**
     * @param latest 생성 순번 기준 최신 번호. 첫 리비전이면 null이다.
     * @throws studio.plm.core.common.PlmException 모듈이 지원하지 않는 변경일 때
     */
    fun next(latest: RevisionNumber?, change: RevisionChange): RevisionNumber
}
