package studio.plm.core.auth

import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder
import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/**
 * BCrypt 비밀번호 해시·검증, 타이밍 공격 방어용 더미 검증, 불투명 토큰 생성 및 SHA-256 해시 유틸리티.
 */
@Component
class PasswordHasher(props: AuthProperties) {
    private val encoder = BCryptPasswordEncoder(props.bcryptStrength)
    private val dummyHash: String = encoder.encode("plm-studio-timing-defense-placeholder")

    fun encode(rawPassword: String): String = encoder.encode(rawPassword)

    fun matches(rawPassword: String, encodedHash: String): Boolean {
        if (rawPassword.toByteArray(Charsets.UTF_8).size > MAX_UTF8_BYTES) {
            encoder.matches(TIMING_PLACEHOLDER, dummyHash)
            return false
        }
        return encoder.matches(rawPassword, encodedHash)
    }

    /** 미존재·비활성·자격증명 없음 경로에서도 BCrypt 비용을 동일하게 소비해 타이밍 기반 계정 열거를 방어한다. */
    fun dummyVerify(rawPassword: String) {
        val candidate = if (rawPassword.toByteArray(Charsets.UTF_8).size <= MAX_UTF8_BYTES) rawPassword else TIMING_PLACEHOLDER
        encoder.matches(candidate, dummyHash)
    }

    /** 비밀번호 정책 검증: 최소 8자, UTF-8 최대 72바이트(BCrypt 상한), 영문과 숫자를 모두 포함해야 한다. */
    fun validatePolicy(password: String, field: String = "newPassword") {
        if (password.isBlank()) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "비밀번호를 입력하세요.")
        }
        val utf8Bytes = password.toByteArray(Charsets.UTF_8).size
        if (password.length < MIN_LENGTH || utf8Bytes > MAX_UTF8_BYTES) {
            throw PlmException.invalidInput(
                ViolationCode.OUT_OF_RANGE,
                field,
                "비밀번호는 영문과 숫자를 포함한 ${MIN_LENGTH}~${MAX_UTF8_BYTES}바이트여야 합니다.",
            )
        }
        val hasLetter = password.any { it in 'a'..'z' || it in 'A'..'Z' }
        val hasDigit = password.any { it in '0'..'9' }
        if (!hasLetter || !hasDigit) {
            throw PlmException.invalidInput(
                ViolationCode.INVALID_FORMAT,
                field,
                "비밀번호는 영문과 숫자를 포함한 ${MIN_LENGTH}~${MAX_UTF8_BYTES}바이트여야 합니다.",
            )
        }
    }

    companion object {
        const val MIN_LENGTH = 8
        const val MAX_UTF8_BYTES = 72
        private const val TIMING_PLACEHOLDER = "plm-studio-timing-defense-placeholder"
        private const val TOKEN_BYTES = 32
        private val RANDOM = SecureRandom()

        /** 32바이트 보안 난수를 패딩 없는 Base64URL 문자열(43자)로 생성한다. */
        fun generateOpaqueToken(): String {
            val bytes = ByteArray(TOKEN_BYTES)
            RANDOM.nextBytes(bytes)
            return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        }

        /** 세션 토큰을 DB 저장용 64자리 소문자 SHA-256 16진수 문자열로 변환한다. */
        fun sha256Hex(value: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
            val sb = StringBuilder(digest.size * 2)
            for (b in digest) {
                sb.append(HEX[(b.toInt() ushr 4) and 0x0f])
                sb.append(HEX[b.toInt() and 0x0f])
            }
            return sb.toString()
        }

        /** 상수 시간 비교(MessageDigest.isEqual)로 CSRF 토큰 등을 검증한다. */
        fun constantTimeEquals(left: String?, right: String?): Boolean {
            if (left == null || right == null) return false
            return MessageDigest.isEqual(left.toByteArray(Charsets.UTF_8), right.toByteArray(Charsets.UTF_8))
        }

        private val HEX = "0123456789abcdef".toCharArray()
    }
}
