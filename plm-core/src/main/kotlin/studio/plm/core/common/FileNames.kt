package studio.plm.core.common

/** 저장할 파일명 규칙. 앞뒤 공백 제거와 오류 응답은 호출자가 맡는다. */
object FileNames {
    private const val MAX_LENGTH = 255

    /** 경로 구분자·제어 문자가 없는 1~255자 이름인지 확인한다. [name]은 앞뒤 공백을 제거한 값이다. */
    fun isValid(name: String): Boolean =
        name.isNotEmpty() && name.length <= MAX_LENGTH && name != "." && name != ".." &&
            name.none { it == '/' || it == '\\' || it.isISOControl() }
}
