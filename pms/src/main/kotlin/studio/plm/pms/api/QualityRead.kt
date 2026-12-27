package studio.plm.pms.api

/** 필수 산출물 슬롯 하나의 최신 근거. */
data class EvidenceItem(
    val deliverableId: String,
    val title: String,
    /** 등록된 리비전이 없으면 null이다. */
    val revisionId: String?,
    val status: DeliverableStatus?,
)

/** 게이트 통과를 막는 미해결 blocking 티켓. */
data class BlockerItem(val ticketId: String, val title: String, val gateId: String?)

data class PendingDeliverable(val deliverableId: String, val title: String, val approvalId: String)

/**
 * 게이트·대시보드·멤버 검증용 읽기 포트(W3 구현, W2 소비).
 *
 * 구현은 저장소에만 의존해 서비스 사이의 순환 주입을 막는다. 권한 검사는 호출자가 끝낸 상태다.
 */
interface QualityRead {
    /** 해당 게이트의 필수(required=true) 슬롯 전체. 비어 있으면 필수 산출물이 하나도 없다는 뜻이다. */
    fun evidence(projectId: String, gateId: String): List<EvidenceItem>

    /** 산출물 ID → 제목. 다른 프로젝트의 산출물이거나 없는 ID는 빠진다. */
    fun deliverableTitles(projectId: String, deliverableIds: Set<String>): Map<String, String>

    /** 필수 여부와 관계없이 해당 게이트에서 결재 중인 산출물. */
    fun pendingDeliverables(projectId: String, gateId: String): List<PendingDeliverable>

    /** 프로젝트 공통(gateId=null)과 해당 게이트의 OPEN/IN_PROGRESS blocking 티켓. */
    fun blockers(projectId: String, gateId: String): List<BlockerItem>

    /** projectId → 미해결 blocking 티켓 수. 0건인 프로젝트는 빠질 수 있다. */
    fun blockingCount(projectIds: Set<String>): Map<String, Int>

    /** 사용자가 통과하지 않은 게이트의 산출물 소유자이거나 미해결 티켓 담당자인지. 멤버 해제·역할 변경 전에 확인한다. */
    fun hasAssignments(projectId: String, userId: String): Boolean
}
