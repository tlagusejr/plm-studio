package studio.plm.pdm.api

import studio.plm.core.approval.ApprovalDecision
import studio.plm.core.approval.ApprovalTargetHandler
import studio.plm.core.approval.SubjectType
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.Violation
import studio.plm.core.revision.LifecycleState

/** ECO가 고정한 대상 하나. entityType은 [PdmRefs.RELEASABLE] 중 하나다. */
data class ReleaseItem(
    val entityType: String,
    val entityId: String,
    /** 변경 전 개정. 가장 최근에 릴리스된 개정이며 첫 릴리스일 때만 null이다. */
    val fromRevisionId: String?,
    /** 이번에 릴리스할 개정(core_revision.id). */
    val toRevisionId: String,
)

/** 다른 기능이 표시만 할 때 쓰는 개정 요약. */
data class ReleaseRevisionInfo(
    val entityType: String,
    val entityId: String,
    val number: String,
    val name: String,
    val revisionId: String,
    val revisionLabel: String,
    val iteration: Int,
    val state: LifecycleState,
    /** BOM만 값이 있다. */
    val usage: BomUsage? = null,
)

/**
 * ECO 릴리스 대상 유형별 포트. A는 PART·BOM을, B는 DOCUMENT를 각각 빈으로 등록한다.
 *
 * 소비자는 이 빈을 직접 고르지 않고 `pdm.shared.PdmReleaseCoordinator`만 호출한다. 상태 전이는 코디네이터가
 * core RevisionService로 처리하므로 구현은 전이를 하지 않는다.
 */
interface PdmReleaseTarget {
    val entityType: String

    /**
     * 마스터 행을 주어진 순서(ID 오름차순)대로 FOR UPDATE로 잠근다. 없거나 다른 범위의 ID는 404다.
     *
     * core_revision은 코디네이터가 바로 이어서 잠그므로 여기서 잠그지 않는다.
     */
    fun lockAll(scopeId: String, entityIds: List<String>)

    /** 개정 ID → 표시 정보. 없거나 다른 범위의 개정은 결과에서 뺀다. 권한 검사는 호출자가 끝낸 상태다. */
    fun describe(scopeId: String, revisionIds: Set<String>): Map<String, ReleaseRevisionInfo>

    /**
     * 유형 고유의 릴리스 조건을 검사하고 위반을 돌려준다. 데이터를 바꾸지 않는다.
     *
     * @param plannedRevisionIds 같은 ECO에서 함께 릴리스되는 모든 개정. 하위 참조는 RELEASED이거나 여기에 있어야 한다.
     */
    fun validate(scopeId: String, items: List<ReleaseItem>, plannedRevisionIds: Set<String>): List<Violation>
}

/**
 * PDM 결재 대상. 빈 하나가 core의 전이 콜백과 결정 전 잠금을 함께 맡는다(B의 ECO).
 *
 * core의 [ApprovalTargetHandler]를 따로 등록하지 않는다.
 */
interface PdmApprovalSubject : ApprovalTargetHandler {
    val entityType: String

    override fun supports(subjectType: SubjectType): Boolean = subjectType == SubjectType(ModuleCodes.PDM, entityType)

    /**
     * 범위 루트를 잠근 직후, 결재 요청·단계 행을 잠그기 전에 호출된다.
     *
     * 대상 마스터(ECO)를 먼저 잠그고, 이어서 `PdmReleaseCoordinator.lock`으로 릴리스 대상 마스터와 개정을 (유형, ID) 순으로 잠근다.
     * 그다음 요청이 현재 활성 결재인지 확인한다.
     * 아니면 409 INVALID_TRANSITION이다. 상태를 바꾸지 않는다.
     */
    fun lockForDecision(scope: LockedPdmScope, approvalId: String, subject: ExternalArtifactRef, decision: ApprovalDecision)
}

data class PdmReference(
    val scopeId: String,
    val displayName: String,
    /** 요청이 null이면 최신 개정, 값이 있으면 같은 개정이다. 개정이 없는 유형은 null이다. */
    val revisionId: String?,
)

/** 모듈 링크·딥링크용 유형별 해석기. `pdm.shared`의 공통 라우터가 권한을 확인하고 호출한다. */
interface PdmReferenceReader {
    val entityType: String

    /** 고정 개정이 없거나 다른 객체 소속이면 null이다. 최신본으로 대체하지 않는다. */
    fun find(entityId: String, revisionId: String?): PdmReference?

    /** 객체 ID → 소속 범위. 없는 객체는 빠진다. 여러 건을 한 번에 가릴 때 쓰며 권한은 호출자가 확인한다. */
    fun findScopeIds(entityIds: Set<String>): Map<String, String> =
        entityIds.mapNotNull { id -> find(id, null)?.let { id to it.scopeId } }.toMap()
}

/** 소유자를 바꿀 수 있는 유형. 권한·버전·새 소유자의 자격은 `pdm.shared`가 확인하고 감사도 그쪽에서 남긴다. */
interface PdmOwnedTarget {
    val entityType: String

    /** 이 범위에 없으면 null이다. 잠그지 않는다. */
    fun findOwner(scopeId: String, entityId: String): String?

    /** 범위 루트를 잠근 뒤 부른다. 마스터를 잠그고 바꿀 수 있는 상태인지 확인한 다음 소유자를 바꾼다. */
    fun changeOwner(scopeId: String, entityId: String, ownerId: String)
}

/** 멤버 해제나 편집 권한이 없는 역할로의 변경을 막는 유형별 검사. */
fun interface PdmMembershipGuard {
    /** 남은 초안은 MEMBER_HAS_DRAFTS, 체크아웃은 MEMBER_HAS_CHECKOUTS로 돌려준다. 없으면 빈 목록이다. */
    fun blockers(scopeId: String, userId: String): List<Violation>
}

/**
 * PDM 데모 데이터. PLM_DEMO와 PLM_SEED가 모두 켜진 local/test에서만 사용자 시드 뒤 같은 트랜잭션에서 실행한다.
 *
 * 순서: 범위 10(Wave 1) → 품목·BOM 20(A) → 문서·ECO 30(B). 이미 있으면 덮어쓰지 않고 업무 서비스만 호출한다.
 */
interface PdmDemoContributor {
    fun seed()
}

/** 데모 범위 코드. 계정은 공통 데모 사용자(pm, engineer, qa, director, viewer)를 쓴다. */
object PdmDemoFixtures {
    const val SCOPE_MAIN = "PDM-001"
}
