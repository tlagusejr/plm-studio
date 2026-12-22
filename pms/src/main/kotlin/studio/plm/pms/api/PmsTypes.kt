package studio.plm.pms.api

import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.ScopeRef
import studio.plm.core.revision.LifecycleState

enum class ProjectRole { PM, MEMBER, APPROVER, VIEWER }

enum class ProjectStatus {
    ACTIVE,
    COMPLETED,
    CANCELLED,
    ;

    /** COMPLETED와 CANCELLED는 읽기 전용이다. */
    val writable: Boolean get() = this == ACTIVE
}

/** 게이트 순서. seq는 1부터 시작한다. */
enum class GateStage { PLAN, DESIGN, VERIFY, LAUNCH }

enum class GateStatus { LOCKED, OPEN, IN_REVIEW, PASSED }

/** API에 노출하는 산출물 리비전 상태. 저장 값은 core의 [LifecycleState] 하나뿐이다. */
enum class DeliverableStatus {
    DRAFT,
    IN_REVIEW,
    APPROVED,
    REJECTED,
    ;

    companion object {
        /** OBSOLETE는 1차 PMS가 만들지 않으므로 나타나면 데이터 오류다. */
        fun from(state: LifecycleState): DeliverableStatus = when (state) {
            LifecycleState.IN_WORK -> DRAFT
            LifecycleState.IN_REVIEW -> IN_REVIEW
            LifecycleState.RELEASED -> APPROVED
            LifecycleState.REJECTED -> REJECTED
            LifecycleState.OBSOLETE -> error("PMS 산출물은 OBSOLETE 상태를 사용하지 않습니다.")
        }
    }
}

/** PMS 객체 참조와 결재 대상 유형. W2·W3는 문자열을 직접 쓰지 않고 이 값을 사용한다. */
object PmsRefs {
    const val PROJECT = "PROJECT"
    const val GATE = "GATE"
    const val TASK = "TASK"
    const val DELIVERABLE = "DELIVERABLE"
    const val TICKET = "TICKET"
    const val MEMBER = "MEMBER"

    fun scope(projectId: String) = ScopeRef(ModuleCodes.PMS, projectId)

    fun ref(type: String, id: String, revisionId: String? = null) = ExternalArtifactRef(ModuleCodes.PMS, type, id, revisionId)

    fun project(id: String) = ref(PROJECT, id)
    fun gate(id: String) = ref(GATE, id)
    fun task(id: String) = ref(TASK, id)
    fun deliverable(id: String, revisionId: String? = null) = ref(DELIVERABLE, id, revisionId)
    fun ticket(id: String) = ref(TICKET, id)
}
