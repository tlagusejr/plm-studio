package studio.plm.app.observability

import java.util.Locale

/**
 * 로그·모니터링 출력 전 민감 헤더, 파라미터, 인라인 비밀값, 로그 인젝션 문자를 마스킹한다.
 */
object SensitiveDataMasker {
    const val MASK = "***"

    private val SENSITIVE_EXACT_HEADERS = setOf(
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "x-metrics-token",
        "x-api-key",
        "x-auth-token",
    )

    private val SENSITIVE_KEY_TOKENS = listOf(
        "password",
        "passwd",
        "pwd",
        "token",
        "secret",
        "apikey",
        "api_key",
        "api-key",
        "authorization",
        "cookie",
        "credential",
        "access_key",
        "private_key",
    )

    private val BEARER_PATTERN = Regex("""(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+""")
    private val INLINE_KV_PATTERN = Regex(
        """(?i)\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|token|secret|api[_-]?key|authorization|cookie|credential)[A-Za-z0-9_.-]*)\s*([=:])\s*([^\s,&;]+)""",
    )

    fun isSensitiveHeader(name: String): Boolean {
        val lower = name.trim().lowercase(Locale.ROOT)
        return lower in SENSITIVE_EXACT_HEADERS || SENSITIVE_KEY_TOKENS.any { lower.contains(it) }
    }

    fun isSensitiveKey(key: String): Boolean {
        val lower = key.trim().lowercase(Locale.ROOT)
        return lower in SENSITIVE_EXACT_HEADERS || SENSITIVE_KEY_TOKENS.any { lower.contains(it) }
    }

    fun maskHeaderValue(name: String, value: String?): String? {
        if (value == null) return null
        return if (isSensitiveHeader(name)) MASK else sanitizeLogValue(value)
    }

    fun maskHeaders(headers: Map<String, String?>): Map<String, String?> =
        headers.entries.associate { (name, value) -> name to maskHeaderValue(name, value) }

    fun maskParameterValue(name: String, value: String?): String? {
        if (value == null) return null
        return if (isSensitiveKey(name)) MASK else sanitizeLogValue(value)
    }

    fun maskQueryString(query: String?): String? {
        if (query.isNullOrEmpty()) return query
        return query.split('&').joinToString("&") { part ->
            val eq = part.indexOf('=')
            if (eq < 0) {
                sanitizeLogValue(part)
            } else {
                val rawKey = part.substring(0, eq)
                val rawValue = part.substring(eq + 1)
                val safeKey = sanitizeLogValue(rawKey)
                val safeValue = if (isSensitiveKey(rawKey)) MASK else sanitizeLogValue(rawValue)
                "$safeKey=$safeValue"
            }
        }
    }

    fun maskKeyValues(values: Map<String, Any?>): Map<String, Any?> =
        values.entries.associate { (key, value) ->
            key to when {
                value == null -> null
                isSensitiveKey(key) -> MASK
                value is Map<*, *> -> maskKeyValues(value.entries.associate { (k, v) -> k.toString() to v })
                value is String -> maskInlineSecrets(value)
                else -> value
            }
        }

    fun maskInlineSecrets(text: String?): String? {
        if (text == null) return null
        val sanitized = sanitizeLogValue(text)
        val withoutBearer = BEARER_PATTERN.replace(sanitized) { match -> "${match.groupValues[1]} $MASK" }
        return INLINE_KV_PATTERN.replace(withoutBearer) { match -> "${match.groupValues[1]}${match.groupValues[2]}$MASK" }
    }

    /** CR/LF 및 ASCII 제어문자를 치환해 로그 인젝션을 막는다. */
    fun sanitizeLogValue(value: String?): String {
        if (value.isNullOrEmpty()) return ""
        val sb = StringBuilder(value.length)
        for (ch in value) {
            when {
                ch == '\r' || ch == '\n' || ch == '\t' -> sb.append(' ')
                ch.code < 0x20 || ch.code == 0x7F -> sb.append('_')
                else -> sb.append(ch)
            }
        }
        return sb.toString()
    }
}
