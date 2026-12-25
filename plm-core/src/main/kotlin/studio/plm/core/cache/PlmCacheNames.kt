package studio.plm.core.cache

/**
 * PLM Studio 캐시 슬롯 이름 단일 기준.
 *
 * 1단계(사용자 읽기 캐시)와 2단계 예약 슬롯(공통코드·시스템 설정)을 함께 정의한다.
 * 쓰기/잠금(`UserAdminService.lock`), 결재자 자격 확인(`UserService.findActiveIds`),
 * 비활성 포함 목록(`UserService.listByActive`)은 절대 캐시하지 않는다.
 */
object PlmCacheNames {
    // 1단계: 사용자 읽기 캐시
    const val ACTIVE_ACTOR_BY_LOGIN = "active-actor-by-login"
    const val USER_VIEW_BY_LOGIN = "user-view-by-login"
    const val USER_LIST_ACTIVE = "user-list-active"

    // 2단계 예약 슬롯: 공통코드 / 시스템 설정
    const val COMMON_CODE_BY_GROUP = "common-code-by-group"
    const val SYSTEM_SETTINGS_PUBLIC = "system-settings-public"
    const val SYSTEM_SETTINGS_ALL = "system-settings-all"

    /** 단일 키로 전체 목록을 담는 캐시의 고정 키. */
    const val SINGLETON_KEY = "all"

    /** 공식 캐시 슬롯 목록 (표시 순서 고정). */
    val ALL: List<String> = listOf(
        ACTIVE_ACTOR_BY_LOGIN,
        USER_VIEW_BY_LOGIN,
        USER_LIST_ACTIVE,
        COMMON_CODE_BY_GROUP,
        SYSTEM_SETTINGS_PUBLIC,
        SYSTEM_SETTINGS_ALL,
    )

    val ALL_SET: Set<String> = ALL.toSet()

    val DESCRIPTIONS: Map<String, String> = mapOf(
        ACTIVE_ACTOR_BY_LOGIN to "로그인별 활성 행위자(Actor) 조회 캐시",
        USER_VIEW_BY_LOGIN to "로그인별 사용자 요약(UserView) 조회 캐시",
        USER_LIST_ACTIVE to "활성 사용자 전체 목록 캐시",
        COMMON_CODE_BY_GROUP to "공통코드 그룹별 조회 캐시 (2단계 예약)",
        SYSTEM_SETTINGS_PUBLIC to "공개 시스템 설정 캐시 (2단계 예약)",
        SYSTEM_SETTINGS_ALL to "전체 시스템 설정 캐시 (2단계 예약)",
    )

    fun isKnown(cacheName: String): Boolean = cacheName in ALL_SET

    fun descriptionOf(cacheName: String): String = DESCRIPTIONS[cacheName] ?: cacheName
}
