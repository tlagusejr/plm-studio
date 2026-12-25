package studio.plm.app.auth

import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.http.HttpHeaders
import org.springframework.http.ResponseCookie
import org.springframework.stereotype.Component
import studio.plm.core.auth.AuthProperties
import java.time.Duration

/**
 * PLM_SESSION(HttpOnly) 및 PLM_CSRF(HttpOnly=false) 쿠키 발급·만료·추출 도우미.
 */
@Component
class AuthCookieSupport(private val props: AuthProperties) {

    fun setAuthCookies(response: HttpServletResponse, sessionToken: String, csrfToken: String) {
        val maxAge = Duration.ofHours(props.sessionTtlHours)
        response.addHeader(HttpHeaders.SET_COOKIE, buildCookie(SESSION_COOKIE, sessionToken, httpOnly = true, maxAge = maxAge).toString())
        response.addHeader(HttpHeaders.SET_COOKIE, buildCookie(CSRF_COOKIE, csrfToken, httpOnly = false, maxAge = maxAge).toString())
    }

    fun clearAuthCookies(response: HttpServletResponse) {
        response.addHeader(HttpHeaders.SET_COOKIE, buildCookie(SESSION_COOKIE, "", httpOnly = true, maxAge = Duration.ZERO).toString())
        response.addHeader(HttpHeaders.SET_COOKIE, buildCookie(CSRF_COOKIE, "", httpOnly = false, maxAge = Duration.ZERO).toString())
    }

    fun extractSessionTokens(request: HttpServletRequest): List<String> =
        request.cookies
            ?.filter { it.name == SESSION_COOKIE }
            ?.mapNotNull { it.value?.takeIf(String::isNotBlank) }
            .orEmpty()

    fun hasAuthCookies(request: HttpServletRequest): Boolean =
        request.cookies?.any { it.name == SESSION_COOKIE || it.name == CSRF_COOKIE } == true

    private fun buildCookie(name: String, value: String, httpOnly: Boolean, maxAge: Duration): ResponseCookie =
        ResponseCookie.from(name, value)
            .httpOnly(httpOnly)
            .secure(props.cookieSecure)
            .path("/")
            .sameSite("Lax")
            .maxAge(maxAge)
            .build()

    companion object {
        const val SESSION_COOKIE = "PLM_SESSION"
        const val CSRF_COOKIE = "PLM_CSRF"
        const val CSRF_HEADER = "X-CSRF-Token"
    }
}
