package studio.plm.pdm.api

import studio.plm.core.user.Actor

/** 읽기 권한이 확인된 PDM 범위. */
data class PdmReadScope(
    val scopeId: String,
    val code: String,
    val name: String,
    val ownerId: String,
    /** 멤버가 아닌 ADMIN은 null이다. */
    val role: PdmRole?,
    /** 응답의 scopeVersion이며 다음 쓰기의 If-Match 값이다. */
    val version: Long,
    val ownerChangeRule: PdmOwnerChangeRule,
)

/** pdm_scope 행을 잠그고 권한·버전을 확인한 쓰기 범위. 현재 트랜잭션 안에서만 유효하다. */
data class LockedPdmScope(
    val scopeId: String,
    val ownerId: String,
    /** 쓰기는 ADMIN도 멤버 역할을 따르므로 항상 값이 있다. */
    val role: PdmRole,
    val version: Long,
    /** 잠근 행에서 읽은 값이다. */
    val ownerChangeRule: PdmOwnerChangeRule,
)

/**
 * PDM 범위의 접근·잠금·버전 단일 창구. Wave 1의 `pdm.shared`가 구현하고 모든 기능이 소비한다.
 *
 * 쓰기의 확인 순서는 범위 존재(404) → 활성 멤버(403) → 하위 소속(404) → 행위 권한(403) → 버전(409 STALE_VERSION) →
 * 전이·불변식(400/409)이다.
 */
interface PdmAccess {
    /** 없는 범위는 404, 활성 멤버도 ADMIN도 아니면 403이다. 목록·상세·역조회·diff·감사·다운로드가 모두 먼저 호출한다. */
    fun requireRead(scopeId: String, actor: Actor): PdmReadScope

    /** 읽을 수 있는 범위만 담는다. 예외를 던지지 않으며 결재함·참조 해석의 일괄 필터에 쓴다. */
    fun findReadable(scopeIds: Set<String>, actor: Actor): Map<String, PdmReadScope>

    /**
     * 현재 쓰기 트랜잭션의 첫 업무 SQL로 pdm_scope PK 단건을 FOR UPDATE로 잠근다(MANDATORY).
     *
     * 이 호출 전에 같은 트랜잭션에서 다른 SELECT를 하지 않는다. [authorize]는 멤버 확인 뒤, 버전 비교 앞에서 한 번
     * 실행되며 하위 소속(404)과 행위 권한(403)만 확인한다. 데이터를 바꾸거나 전이·불변식을 검사하지 않는다.
     */
    fun lockForWrite(scopeId: String, actor: Actor, expectedVersion: Long, authorize: (LockedPdmScope) -> Unit): LockedPdmScope

    /**
     * 변경을 모두 끝낸 뒤 정확히 한 번 호출한다. flush하고 1 증가한 새 scopeVersion을 돌려준다(MANDATORY).
     *
     * [lockForWrite] 뒤에 빠뜨리면 커밋 직전에 IllegalStateException으로 트랜잭션 전체를 롤백한다.
     */
    fun finishWrite(scopeId: String): Long

    /** 모든 ID가 role=APPROVER인 활성 멤버여야 한다. 아니면 400 INVALID_INPUT과 APPROVER_NOT_ELIGIBLE이다. */
    fun requireApprovers(scopeId: String, approverIds: List<String>)
}

/** 생성·초안 편집·체크아웃처럼 편집 역할이 필요한 쓰기의 공통 검사. */
fun LockedPdmScope.requireEditor() {
    if (!role.canEdit) throw studio.plm.core.common.PlmException.forbidden()
}

/**
 * MANAGER는 언제나 소유자를 바꾼다. 편집 역할인 현재 소유자는 범위 규칙이 [PdmOwnerChangeRule.MANAGER_AND_OWNER]일 때만 바꾼다.
 * ADMIN도 멤버 역할을 따른다.
 *
 * 누가 바꿀 수 있는지는 여기에서만 정한다.
 */
fun LockedPdmScope.requireOwnerChange(ownerId: String, actor: Actor) {
    requireEditor()
    if (role == PdmRole.MANAGER) return
    when (ownerChangeRule) {
        PdmOwnerChangeRule.MANAGER_ONLY ->
            throw studio.plm.core.common.PlmException.forbidden("이 범위에서는 MANAGER만 소유자를 바꿀 수 있습니다.")
        PdmOwnerChangeRule.MANAGER_AND_OWNER ->
            if (ownerId != actor.userId) throw studio.plm.core.common.PlmException.forbidden("MANAGER나 현재 소유자만 소유자를 바꿀 수 있습니다.")
    }
}

/** 초안은 소유자만 고친다. MANAGER와 ADMIN도 예외가 아니다. */
fun LockedPdmScope.requireDraftOwner(ownerId: String, actor: Actor) {
    requireEditor()
    if (ownerId != actor.userId) throw studio.plm.core.common.PlmException.forbidden("초안 소유자만 변경할 수 있습니다.")
}
