package studio.plm.pms.api

import studio.plm.core.user.Actor
import java.time.LocalDate

/** 읽기 권한이 확인된 프로젝트. */
data class ProjectReadScope(
    val projectId: String,
    val code: String,
    val name: String,
    val ownerId: String,
    /** 멤버가 아닌 ADMIN은 null이다. */
    val role: ProjectRole?,
    val status: ProjectStatus,
    /** 현재 pms_project.version. 응답의 projectVersion이며 다음 쓰기의 If-Match 값이다. */
    val version: Long,
)

/** pms_project 행을 잠그고 권한·버전을 확인한 쓰기 범위. 현재 트랜잭션 안에서만 유효하다. */
data class LockedProjectScope(
    val projectId: String,
    val ownerId: String,
    /** 쓰기는 ADMIN도 멤버 역할을 따르므로 항상 값이 있다. */
    val role: ProjectRole,
    val status: ProjectStatus,
    /** 결재 중이거나 열린 현재 단계. 프로젝트가 끝났으면 null이다. */
    val currentGateId: String?,
    val version: Long,
    val startDate: LocalDate,
    val endDate: LocalDate,
)

data class ProjectMemberView(val userId: String, val displayName: String, val role: ProjectRole)

/**
 * 프로젝트 접근·잠금·버전의 단일 창구(W2 구현, W3 소비).
 *
 * 쓰기의 확인 순서는 프로젝트 존재(404) → 멤버(403) → 하위 소속(404) → 행위 권한(403) → 버전(409 STALE_VERSION) →
 * 전이·불변식(400/409)이다. 하위 소속이나 행위 권한을 확인하는 쓰기는 [lockForWriteAuthorized]로 시작하고,
 * 전이 검증과 변경을 끝낸 뒤 [finishWrite]를 호출한다.
 */
interface ProjectAccess {
    /** 없는 프로젝트는 404, 접근 권한이 없으면 403이다. */
    fun requireRead(projectId: String, actor: Actor): ProjectReadScope

    /** 읽을 수 있는 프로젝트만 담아 반환한다. 예외를 던지지 않으며 결재함·목록의 일괄 필터에 쓴다. */
    fun findReadable(projectIds: Set<String>, actor: Actor): Map<String, ProjectReadScope>

    /**
     * 현재 쓰기 트랜잭션의 첫 업무 SQL로 pms_project PK 단건을 FOR UPDATE로 잠근다.
     *
     * 이 호출 전에 같은 트랜잭션에서 다른 SELECT를 하지 않는다. 확인 순서는 존재(404) → 멤버(403) →
     * 버전(409 STALE_VERSION)이다. status 검사는 호출자가 [ProjectStatus.writable]로 한다.
     *
     * 하위 소속(404)이나 행위 권한(403)도 확인하는 쓰기는 이 메서드 대신 [lockForWriteAuthorized]를 쓴다.
     * 여기서 돌아온 뒤에 확인하면 409가 404·403보다 먼저 나간다.
     */
    fun lockForWrite(projectId: String, actor: Actor, expectedVersion: Long): LockedProjectScope

    /**
     * [lockForWrite]와 같이 잠그되, 멤버 확인 후 버전 비교 전에 [authorize]를 한 번 실행한다.
     *
     * 확인 순서는 존재(404) → 멤버(403) → [authorize]의 하위 소속(404)·행위 권한(403) → 버전(409 STALE_VERSION)이다.
     * [authorize]는 잠금 안에서 실행되므로 하위 행을 조회해도 된다. 데이터를 바꾸거나 전이·불변식을 검사하지 않는다.
     *
     * 운영 구현은 반드시 재정의하고 [lockForWrite]와 같은 트랜잭션 전파(MANDATORY)를 적용한다. 기본 구현은 재정의
     * 전에도 권한 검사가 빠지지 않게 [authorize]를 실행하지만, 버전을 먼저 비교하므로 위 순서를 보장하지 않는다.
     */
    fun lockForWriteAuthorized(
        projectId: String,
        actor: Actor,
        expectedVersion: Long,
        authorize: (LockedProjectScope) -> Unit,
    ): LockedProjectScope = lockForWrite(projectId, actor, expectedVersion).also(authorize)

    /**
     * 변경을 모두 끝낸 뒤 한 번 호출한다. 루트가 바뀌지 않았으면 changeSeq를 올려 UPDATE를 유도하고,
     * flush 후의 pms_project.version을 돌려준다.
     */
    fun finishWrite(projectId: String): Long

    /** 활성 사용자이면서 프로젝트 멤버여야 한다. 아니면 400 INVALID_INPUT이다. */
    fun requireMember(projectId: String, userId: String): ProjectMemberView
}
