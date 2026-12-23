package studio.plm.core.common

/**
 * 요청으로 받은 ID의 형식 검사.
 *
 * 앱이 발급하는 ID는 `UUID.randomUUID().toString()`, 즉 소문자 표준 표기 하나뿐이다. MySQL의 `utf8mb4_0900_ai_ci`는
 * 대소문자만 다른 ID도 같은 행으로 찾지만 서비스의 문자열 비교는 구분하므로, 표기가 다른 ID를 조회에 넘기면 비교가
 * 어긋나거나 다른 표기가 참조로 저장된다. 요청 ID는 DB 조회 전에 확인하고, 아니면 "없는 ID"와 같은 응답으로 거절한다.
 */
object EntityIds {
    private val CANONICAL_UUID = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")

    fun isCanonical(id: String): Boolean = CANONICAL_UUID.matches(id)

    /** 표준 표기일 때만 [find]를 부른다. 아니면 조회하지 않고 null이며, 404 문구는 호출자가 정한다. */
    inline fun <T : Any> findCanonical(id: String, find: (String) -> T?): T? = if (isCanonical(id)) find(id) else null
}
