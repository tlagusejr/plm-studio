package studio.plm.core.common

/**
 * 업무 규칙 위반의 단일 예외. RuntimeException이므로 던지면 트랜잭션이 롤백된다.
 *
 * 메시지는 사용자에게 그대로 노출되므로 SQL·경로·비밀값을 넣지 않는다.
 */
class PlmException(
    val code: ErrorCode,
    override val message: String,
    val violations: List<Violation> = emptyList(),
    cause: Throwable? = null,
) : RuntimeException(message, cause) {

    companion object {
        fun invalidInput(message: String, vararg violations: Violation) =
            PlmException(ErrorCode.INVALID_INPUT, message, violations.toList())

        fun invalidInput(code: ViolationCode, field: String, message: String) =
            invalidInput(message, Violation(code = code, message = message, field = field))

        fun unauthenticated(message: String = "인증이 필요합니다.") = PlmException(ErrorCode.UNAUTHENTICATED, message)

        fun forbidden(message: String = "이 작업을 수행할 권한이 없습니다.") = PlmException(ErrorCode.FORBIDDEN, message)

        fun notFound(message: String = "대상을 찾을 수 없습니다.") = PlmException(ErrorCode.NOT_FOUND, message)

        fun duplicate(message: String) = PlmException(ErrorCode.DUPLICATE, message)

        fun staleVersion(message: String = "다른 사용자가 먼저 변경했습니다. 새로고침 후 다시 시도하세요.") =
            PlmException(ErrorCode.STALE_VERSION, message)

        fun invalidTransition(message: String) = PlmException(ErrorCode.INVALID_TRANSITION, message)

        fun gateBlocked(violations: List<Violation>, message: String = "게이트 통과 조건을 충족하지 못했습니다.") =
            PlmException(ErrorCode.GATE_BLOCKED, message, violations)
    }
}

/**
 * 저장된 파일이 기록한 해시와 다르다. 다시 시도해도 같으므로 500이되 문의하라고 안내한다.
 *
 * 메시지는 로그에만 남는다. 저장 경로는 넣지 않는다.
 */
class StoredFileMismatchException(fileId: String) : IllegalStateException("저장된 파일이 기록한 해시와 다릅니다: $fileId")
