package studio.plm.pms.api

import java.time.LocalDate

data class GateView(
    val id: String,
    val projectId: String,
    val seq: Int,
    val stage: GateStage,
    val status: GateStatus,
    val dueDate: LocalDate,
    val activeRequestId: String?,
)

/** 게이트 소속·상태 확인(W2 구현, W3 소비). */
interface GateAccess {
    /** 다른 프로젝트의 게이트 ID도 404 NOT_FOUND다. 쓰기에서는 lockForWrite 뒤에 호출한다. */
    fun requireGate(projectId: String, gateId: String): GateView
}
