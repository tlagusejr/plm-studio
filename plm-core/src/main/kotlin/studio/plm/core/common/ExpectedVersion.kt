package studio.plm.core.common

/**
 * `If-Match: "숫자"`에서 읽은 예상 프로젝트 버전.
 *
 * plm-app의 인자 해석기가 컨트롤러 파라미터로 주입한다. 헤더 누락·형식 오류는 400 INVALID_INPUT이다.
 */
data class ExpectedVersion(val value: Long) {
    companion object {
        private val STRONG_NUMERIC_TAG = Regex("^\"(0|[1-9][0-9]{0,18})\"$")

        fun parse(header: String?): ExpectedVersion {
            if (header.isNullOrBlank()) {
                throw PlmException.invalidInput(ViolationCode.IF_MATCH_REQUIRED, "If-Match", "If-Match 헤더가 필요합니다.")
            }
            val number = STRONG_NUMERIC_TAG.matchEntire(header.trim())?.groupValues?.get(1)?.toLongOrNull()
                ?: throw PlmException.invalidInput(
                    ViolationCode.IF_MATCH_INVALID,
                    "If-Match",
                    "If-Match는 큰따옴표로 감싼 버전 숫자 하나여야 합니다.",
                )
            return ExpectedVersion(number)
        }
    }
}
