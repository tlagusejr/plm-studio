package studio.plm.pms.api

/**
 * 데모 데이터 기여자. plm-app이 PLM_DEMO와 PLM_SEED가 모두 켜졌을 때 한 트랜잭션에서 @Order 순으로 호출한다.
 *
 * 순서: 사용자 10(W1) → 프로젝트·게이트·WBS 20(W2) → 산출물·티켓·결재 30(W3).
 *
 * - 구현은 호출한 트랜잭션에 참여한다. REQUIRES_NEW나 별도 커밋을 쓰지 않는다.
 * - login·code로 이미 있는지 확인해 최초 한 번만 만든다. 사용자가 고친 값을 덮어쓰지 않는다.
 * - 업무 서비스를 그대로 호출하고 시드 전용 우회 경로를 만들지 않는다.
 */
interface DemoContributor {
    fun seed()
}

/** 데모 계정과 프로젝트 코드. 시드와 테스트가 함께 쓴다. */
object DemoFixtures {
    const val ADMIN = "admin"
    const val PM = "pm"
    const val ENGINEER = "engineer"
    const val QA = "qa"
    const val DIRECTOR = "director"
    const val VIEWER = "viewer"
    const val OUTSIDER = "outsider"

    const val PROJECT_MAIN = "NPD-001"
    const val PROJECT_PENDING = "NPD-002"
}
