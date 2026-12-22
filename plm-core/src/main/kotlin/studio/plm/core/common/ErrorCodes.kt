package studio.plm.core.common

/** 응답 `code`. docs/openapi.yaml의 ErrorCode enum과 같아야 한다(OpenApiContractTest가 대조). */
enum class ErrorCode(val httpStatus: Int) {
    INVALID_INPUT(400),
    UNAUTHENTICATED(401),
    FORBIDDEN(403),
    NOT_FOUND(404),
    METHOD_NOT_ALLOWED(405),
    STALE_VERSION(409),
    LOCK_CONFLICT(409),
    DUPLICATE(409),
    INVALID_TRANSITION(409),
    APPROVAL_PENDING(409),
    REFERENCE_IN_USE(409),
    PERIOD_CONFLICT(409),
    WBS_CYCLE(409),
    FS_CONFLICT(409),
    GATE_BLOCKED(409),
    INTERNAL_ERROR(500),
}

/** 응답 `violations[].code`. docs/openapi.yaml의 ViolationCode enum과 같아야 한다. */
enum class ViolationCode {
    // 공통 입력
    REQUIRED,
    INVALID_FORMAT,
    OUT_OF_RANGE,
    INVALID_DATE_RANGE,
    DUPLICATE_VALUE,
    IF_MATCH_REQUIRED,
    IF_MATCH_INVALID,

    // 결재
    APPROVER_NOT_ELIGIBLE,
    SELF_APPROVAL,
    DUPLICATE_APPROVER,
    COMMENT_REQUIRED,

    // 모듈 링크
    MODULE_UNAVAILABLE,
    REFERENCE_NOT_FOUND,
    PIN_REVISION_REQUIRED,
    PIN_REVISION_NOT_ALLOWED,
    PIN_REVISION_MISMATCH,

    // 게이트 사유
    REQUIRED_DELIVERABLE_MISSING,
    DELIVERABLE_NOT_APPROVED,
    DELIVERABLE_APPROVAL_PENDING,
    BLOCKING_TICKET_OPEN,
    EVIDENCE_CHANGED,
    HOOK_VIOLATION,
    GATE_NOT_CURRENT,

    // 기간
    TASK_OUT_OF_RANGE,
    GATE_DUE_OUT_OF_RANGE,

    // WBS·FS
    PARENT_CYCLE,
    DEPENDENCY_CYCLE,
    DEPENDENCY_DATE_CONFLICT,
    PREDECESSOR_INCOMPLETE,
    NOT_A_LEAF,
    DERIVED_FIELD_READ_ONLY,
    TASK_HAS_CHILDREN,
    TASK_HAS_DEPENDENCIES,

    // 멤버 해제·역할 변경
    OWNER_ROLE_FIXED,
    MEMBER_PENDING_APPROVER,
    MEMBER_HAS_TASKS,
    MEMBER_HAS_DELIVERABLES,
    MEMBER_HAS_TICKETS,
}

data class Violation(
    val code: ViolationCode,
    val message: String,
    val field: String? = null,
    val entityId: String? = null,
)
