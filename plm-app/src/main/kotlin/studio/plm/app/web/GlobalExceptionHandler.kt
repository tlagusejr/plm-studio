package studio.plm.app.web

import com.fasterxml.jackson.annotation.JsonInclude
import com.fasterxml.jackson.databind.JsonMappingException
import com.fasterxml.jackson.databind.exc.MismatchedInputException
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import jakarta.validation.ConstraintViolationException
import org.apache.catalina.connector.ClientAbortException
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.http.converter.HttpMessageNotReadableException
import org.springframework.validation.FieldError
import org.springframework.web.HttpMediaTypeException
import org.springframework.web.HttpRequestMethodNotSupportedException
import org.springframework.web.bind.MethodArgumentNotValidException
import org.springframework.web.bind.MissingServletRequestParameterException
import org.springframework.web.bind.ServletRequestBindingException
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.bind.annotation.RestControllerAdvice
import org.springframework.web.context.request.async.AsyncRequestNotUsableException
import org.springframework.web.method.annotation.HandlerMethodValidationException
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException
import org.springframework.web.multipart.MaxUploadSizeExceededException
import org.springframework.web.multipart.MultipartException
import org.springframework.web.multipart.support.MissingServletRequestPartException
import org.springframework.web.servlet.NoHandlerFoundException
import org.springframework.web.servlet.resource.NoResourceFoundException
import studio.plm.app.observability.RequestLoggingFilter
import studio.plm.app.observability.RuntimeEventRingBuffer
import studio.plm.app.observability.StaleConflictMetrics
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.StoredFileMismatchException
import studio.plm.core.common.TraceContext
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode

/** 모든 오류 응답의 공통 형식. */
data class ApiError(val code: ErrorCode, val message: String, val traceId: String, val violations: List<ApiViolation>)

@JsonInclude(JsonInclude.Include.NON_NULL)
data class ApiViolation(val code: ViolationCode, val field: String?, val entityId: String?, val message: String)

/** 예외를 {code,message,traceId,violations}로 바꾼다. SQL·스택·클래스명은 응답에 넣지 않는다. */
@RestControllerAdvice
class GlobalExceptionHandler @Autowired constructor(
    private val ringBuffer: RuntimeEventRingBuffer?,
    private val staleConflicts: StaleConflictMetrics?,
) {
    constructor() : this(null, null)

    private val log = LoggerFactory.getLogger(javaClass)

    @ExceptionHandler(PlmException::class)
    fun business(e: PlmException, request: HttpServletRequest): ResponseEntity<ApiError> {
        if (e.code.httpStatus >= 500) {
            recordServerError(request, e.code, e)
        }
        if (e.code == ErrorCode.STALE_VERSION) staleConflicts?.record(request)
        return respond(e.code, e.message, request, e.violations)
    }

    @ExceptionHandler(MethodArgumentNotValidException::class)
    fun beanValidation(e: MethodArgumentNotValidException, request: HttpServletRequest) = invalid(
        request,
        e.bindingResult.allErrors.map {
            Violation(constraintCode(it.code), it.defaultMessage ?: "값이 올바르지 않습니다.", (it as? FieldError)?.field)
        },
    )

    @ExceptionHandler(HandlerMethodValidationException::class)
    fun parameterValidation(e: HandlerMethodValidationException, request: HttpServletRequest) = invalid(
        request,
        e.parameterValidationResults.flatMap { result ->
            result.resolvableErrors.map {
                Violation(constraintCode(it.codes?.lastOrNull()), it.defaultMessage ?: "값이 올바르지 않습니다.", result.methodParameter.parameterName)
            }
        },
    )

    @ExceptionHandler(ConstraintViolationException::class)
    fun constraintViolation(e: ConstraintViolationException, request: HttpServletRequest) = invalid(
        request,
        e.constraintViolations.map {
            Violation(constraintCode(it.constraintDescriptor.annotation.annotationClass.simpleName), it.message, it.propertyPath.toString())
        },
    )

    @Suppress("DEPRECATION") // 2.18에서 필수 값 누락을 구분하는 유일한 타입이다.
    @ExceptionHandler(HttpMessageNotReadableException::class)
    fun unreadable(e: HttpMessageNotReadableException, request: HttpServletRequest): ResponseEntity<ApiError> {
        val field = (e.cause as? JsonMappingException)?.path?.joinToString(".") { it.fieldName ?: "[${it.index}]" }?.ifBlank { null }
        val violation = when (e.cause) {
            is com.fasterxml.jackson.module.kotlin.MissingKotlinParameterException -> Violation(ViolationCode.REQUIRED, "필수 값입니다.", field)
            is MismatchedInputException -> Violation(ViolationCode.INVALID_FORMAT, "값의 형식이 올바르지 않습니다.", field)
            else -> Violation(ViolationCode.INVALID_FORMAT, "JSON 본문을 읽을 수 없습니다.", field)
        }
        return invalid(request, listOf(violation))
    }

    @ExceptionHandler(MethodArgumentTypeMismatchException::class)
    fun typeMismatch(e: MethodArgumentTypeMismatchException, request: HttpServletRequest) =
        invalid(request, listOf(Violation(ViolationCode.INVALID_FORMAT, "값의 형식이 올바르지 않습니다.", e.name)))

    @ExceptionHandler(MissingServletRequestParameterException::class)
    fun missingParameter(e: MissingServletRequestParameterException, request: HttpServletRequest) =
        invalid(request, listOf(Violation(ViolationCode.REQUIRED, "필수 값입니다.", e.parameterName)))

    @ExceptionHandler(MaxUploadSizeExceededException::class)
    fun uploadTooLarge(e: MaxUploadSizeExceededException, request: HttpServletRequest) =
        invalid(request, listOf(Violation(ViolationCode.FILE_TOO_LARGE, "파일이 허용 크기를 넘습니다.", "file")))

    @ExceptionHandler(MissingServletRequestPartException::class)
    fun missingPart(e: MissingServletRequestPartException, request: HttpServletRequest) =
        invalid(request, listOf(Violation(ViolationCode.REQUIRED, "필수 값입니다.", e.requestPartName)))

    @ExceptionHandler(ServletRequestBindingException::class, HttpMediaTypeException::class, MultipartException::class)
    fun badRequest(e: Exception, request: HttpServletRequest) = invalid(request, emptyList())

    @ExceptionHandler(NoResourceFoundException::class, NoHandlerFoundException::class)
    fun noRoute(e: Exception, request: HttpServletRequest) = respond(ErrorCode.NOT_FOUND, "요청한 경로를 찾을 수 없습니다.", request)

    @ExceptionHandler(HttpRequestMethodNotSupportedException::class)
    fun methodNotAllowed(e: HttpRequestMethodNotSupportedException, request: HttpServletRequest): ResponseEntity<ApiError> {
        val headers = HttpHeaders().apply { e.supportedHttpMethods?.let { allow = it } }
        return respond(ErrorCode.METHOD_NOT_ALLOWED, "허용되지 않는 메서드입니다.", request, headers = headers)
    }

    @ExceptionHandler(StoredFileMismatchException::class)
    fun storedFileMismatch(e: StoredFileMismatchException, request: HttpServletRequest): ResponseEntity<ApiError> {
        logFailure(request, e)
        recordServerError(request, ErrorCode.INTERNAL_ERROR, e)
        return respond(
            ErrorCode.INTERNAL_ERROR, "저장된 파일이 올릴 때의 내용과 달라 열 수 없습니다. 다시 시도해도 같으니 추적 ID로 담당자에게 문의하세요.", request,
        )
    }

    /**
     * DB 동시성·중복 예외는 어떤 예외로 감싸여 와도 409로, 나머지는 로그와 traceId로 연결된 500으로 낸다.
     *
     * 본문을 보내던 중이면 오류를 덧붙일 수 없다. 받는 쪽이 끊었으면 조용히 끝내고, 서버가 실패했으면 다시 던져 톰캣이 연결을 끊게 한다.
     */
    @ExceptionHandler(Exception::class)
    fun fallback(e: Exception, request: HttpServletRequest, response: HttpServletResponse): ResponseEntity<ApiError>? {
        val causes = generateSequence<Throwable>(e) { it.cause }.take(10).toList()
        if (causes.any { it is ClientAbortException || it is AsyncRequestNotUsableException }) {
            log.debug("받는 쪽이 연결을 끊음 {} {}", request.method, request.requestURI)
            return null
        }
        if (response.isCommitted) {
            logFailure(request, e)
            throw e
        }
        response.dropBodyHeaders()
        // 업무 예외가 감싸여 올라온 경우 원래 코드를 유지한다.
        causes.filterIsInstance<PlmException>().firstOrNull()?.let { return business(it, request) }
        val code = PersistenceExceptionClassifier.classify(e)
        if (code == null) {
            logFailure(request, e)
            recordServerError(request, ErrorCode.INTERNAL_ERROR, e)
            return respond(ErrorCode.INTERNAL_ERROR, "서버 오류가 발생했습니다. 추적 ID로 문의하세요.", request)
        }
        log.info("동시성·중복 충돌 {} {} -> {} ({})", request.method, request.requestURI, code, e.javaClass.simpleName)
        if (code == ErrorCode.STALE_VERSION) staleConflicts?.record(request)
        val message = when (code) {
            ErrorCode.STALE_VERSION -> "다른 사용자가 먼저 변경했습니다. 새로고침 후 다시 시도하세요."
            ErrorCode.LOCK_CONFLICT -> "다른 작업이 진행 중입니다. 잠시 후 새로고침해 다시 시도하세요."
            else -> "이미 존재하는 값입니다."
        }
        return respond(code, message, request)
    }

    private fun logFailure(request: HttpServletRequest, e: Exception) =
        log.error("처리되지 않은 예외 {} {}", request.method, request.requestURI, e)

    private fun recordServerError(request: HttpServletRequest, code: ErrorCode, e: Exception) {
        request.setAttribute(RequestLoggingFilter.ERROR_RECORDED_ATTRIBUTE, true)
        ringBuffer?.recordError(
            traceId = TraceIdFilter.traceIdOf(request),
            requestId = TraceIdFilter.requestIdOf(request),
            method = request.method,
            path = request.requestURI,
            status = code.httpStatus,
            errorCode = code.name,
            exceptionType = e.javaClass.simpleName,
            userId = TraceContext.currentUserId(),
        )
    }

    /** 보내려던 본문의 헤더를 지운다. 서블릿에는 헤더 하나만 지우는 방법이 없어 모두 비우고 나머지를 되돌린다. */
    private fun HttpServletResponse.dropBodyHeaders() {
        val kept = headerNames.toSet().filterNot { name -> BODY_HEADERS.any { it.equals(name, ignoreCase = true) } }.associateWith { getHeaders(it).toList() }
        reset()
        kept.forEach { (name, values) -> values.forEach { addHeader(name, it) } }
    }

    private fun invalid(request: HttpServletRequest, violations: List<Violation>) =
        respond(ErrorCode.INVALID_INPUT, "입력값을 확인하세요.", request, violations)

    private fun constraintCode(constraint: String?): ViolationCode = when (constraint) {
        "NotNull", "NotBlank", "NotEmpty" -> ViolationCode.REQUIRED
        "Size", "Min", "Max", "Positive", "PositiveOrZero", "DecimalMin", "DecimalMax", "Range", "Digits" -> ViolationCode.OUT_OF_RANGE
        else -> ViolationCode.INVALID_FORMAT
    }

    companion object {
        private val BODY_HEADERS = listOf(
            HttpHeaders.CONTENT_TYPE, HttpHeaders.CONTENT_LENGTH, HttpHeaders.CONTENT_DISPOSITION, HttpHeaders.CACHE_CONTROL,
        )

        fun respond(
            code: ErrorCode,
            message: String,
            request: HttpServletRequest,
            violations: List<Violation> = emptyList(),
            headers: HttpHeaders = HttpHeaders(),
        ): ResponseEntity<ApiError> = ResponseEntity.status(code.httpStatus)
            .headers(headers)
            .contentType(MediaType.APPLICATION_JSON)
            .body(ApiError(code, message, TraceIdFilter.traceIdOf(request), violations.map { ApiViolation(it.code, it.field, it.entityId, it.message) }))
    }
}
