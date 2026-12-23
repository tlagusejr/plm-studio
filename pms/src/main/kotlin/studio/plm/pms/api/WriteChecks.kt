package studio.plm.pms.api

import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode

// 산출물·티켓 쓰기가 함께 쓰는 검증.

private const val MAX_TITLE = 200

internal fun LockedProjectScope.requireWritable() {
    if (!status.writable) throw PlmException.invalidTransition("종료된 프로젝트는 변경할 수 없습니다.")
}

/** 활성 프로젝트 멤버가 아니면 null이다. 필드별 위반 메시지는 호출자가 만든다. */
internal fun ProjectAccess.findMember(projectId: String, userId: String): ProjectMemberView? = try {
    requireMember(projectId, userId)
} catch (e: PlmException) {
    if (e.code != ErrorCode.INVALID_INPUT) throw e
    null
}

/** 앞뒤 공백을 뺀 제목. [subject]는 메시지에 쓸 대상 이름이다. */
internal fun requireTitle(raw: String, subject: String): String {
    val title = raw.trim()
    if (title.isEmpty()) {
        throw PlmException.invalidInput(ViolationCode.REQUIRED, "title", "$subject 제목을 입력하세요.")
    }
    if (title.length > MAX_TITLE) {
        throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "title", "$subject 제목은 ${MAX_TITLE}자 이하입니다.")
    }
    return title
}
