package studio.plm.app.web

import jakarta.servlet.RequestDispatcher
import jakarta.servlet.http.HttpServletRequest
import org.springframework.boot.web.servlet.error.ErrorController
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.ErrorCode

/** 서블릿 컨테이너가 만든 오류(필터 예외, 잘못된 URL 등)도 같은 형식으로 응답한다. */
@RestController
class ApiErrorController : ErrorController {
    @RequestMapping("/error")
    fun error(request: HttpServletRequest): ResponseEntity<ApiError> {
        val code = when (request.getAttribute(RequestDispatcher.ERROR_STATUS_CODE) as? Int) {
            null, 404 -> ErrorCode.NOT_FOUND
            401 -> ErrorCode.UNAUTHENTICATED
            403 -> ErrorCode.FORBIDDEN
            405 -> ErrorCode.METHOD_NOT_ALLOWED
            in 400..499 -> ErrorCode.INVALID_INPUT
            else -> ErrorCode.INTERNAL_ERROR
        }
        return GlobalExceptionHandler.respond(code, "요청을 처리할 수 없습니다.", request)
    }
}
