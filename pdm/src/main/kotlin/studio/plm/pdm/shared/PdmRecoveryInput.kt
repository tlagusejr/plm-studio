package studio.plm.pdm.shared

import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import java.util.Locale

/** 감사 기록은 1000자에서 잘린다. 보유자·개정과 함께 적어도 사유가 잘리지 않는 길이다. */
private const val MAX_RECOVERY_REASON_LENGTH = 500

/** 체크아웃 복구와 ECO 취소의 필수 사유. 앞뒤 공백을 뺀 값을 돌려준다. */
fun requireRecoveryReason(raw: String): String {
    val value = raw.trim()
    if (value.isEmpty()) throw PlmException.invalidInput(ViolationCode.REQUIRED, "reason", "사유를 입력하세요.")
    if (value.length > MAX_RECOVERY_REASON_LENGTH) {
        throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "reason", "사유는 ${MAX_RECOVERY_REASON_LENGTH}자 이하입니다.")
    }
    return value
}

/** 요청자가 대상을 확인하고 직접 입력한 번호. 저장된 번호처럼 대문자로 맞춰 비교한다. */
fun requireConfirmedNumber(raw: String, number: String) {
    if (raw.trim().uppercase(Locale.ROOT) != number) {
        throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "confirmNumber", "확인 번호가 대상 번호와 다릅니다.")
    }
}
