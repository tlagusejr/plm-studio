package studio.plm.core.common

import java.util.Locale

/** 저장·조회·중복 검사·시드·헤더에서 같은 정규화를 쓰기 위한 단일 구현. 로케일은 항상 ROOT다. */
object Normalizers {
    fun login(raw: String): String = raw.trim().lowercase(Locale.ROOT)

    fun projectCode(raw: String): String = raw.trim().uppercase(Locale.ROOT)
}
