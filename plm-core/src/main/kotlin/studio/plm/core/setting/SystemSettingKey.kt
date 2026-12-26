package studio.plm.core.setting

import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode

enum class SystemSettingKey {
    UI_NOTICE_BANNER,
    UI_DEFAULT_PAGE_SIZE,
    UPLOAD_POLICY_NOTICE,
    SESSION_IDLE_NOTICE;

    /** JSON 타입을 먼저 검사한다. DB의 value_type이나 클라이언트가 보낸 메타데이터로 허용 범위를 바꾸지 않는다. */
    fun encode(value: Any?): String {
        if (this == UI_DEFAULT_PAGE_SIZE) {
            if (value !is Int || value !in 10..100) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "value", "페이지 크기는 10~100 사이의 정수여야 합니다.")
            }
            return value.toString()
        }
        if (value !is String) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "value", "안내 문구는 문자열이어야 합니다.")
        }
        val limit = if (this == UI_NOTICE_BANNER) 300 else 1000
        if (value.length > limit) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "value", "안내 문구는 ${limit}자 이내로 입력하세요.")
        }
        return value
    }
}
