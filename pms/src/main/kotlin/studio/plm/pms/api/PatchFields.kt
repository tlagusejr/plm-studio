package studio.plm.pms.api

import com.fasterxml.jackson.databind.JsonNode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import java.time.LocalDate
import java.time.format.DateTimeParseException

/**
 * 산출물·티켓 PATCH 본문의 필드 읽기. 생략된 필드는 null이고, 보낸 필드의 형식이 틀리면 400 INVALID_FORMAT이다.
 *
 * nullable이 아닌 필드에 명시적 null을 보내면 [missing]이 만든 400을 던진다.
 */
internal class PatchFields(private val body: JsonNode, private val missing: (field: String) -> PlmException) {
    init {
        if (!body.isObject) {
            throw PlmException.invalidInput(
                "입력값을 확인하세요.",
                Violation(ViolationCode.INVALID_FORMAT, "요청 본문은 JSON 객체여야 합니다."),
            )
        }
    }

    fun has(field: String): Boolean = body.has(field)

    fun text(field: String, nullable: Boolean = false): String? =
        read(field, nullable) { if (it.isTextual) it.asText() else null }

    fun boolean(field: String): Boolean? =
        read(field, nullable = false) { if (it.isBoolean) it.asBoolean() else null }

    fun nullableInt(field: String): Int? =
        read(field, nullable = true) { if (it.isIntegralNumber && it.canConvertToInt()) it.asInt() else null }

    fun nullableDate(field: String): LocalDate? = read(field, nullable = true) {
        try {
            if (it.isTextual) LocalDate.parse(it.asText()) else null
        } catch (e: DateTimeParseException) {
            null
        }
    }

    fun <E : Enum<E>> enum(field: String, entries: List<E>): E? =
        read(field, nullable = false) { node -> if (node.isTextual) entries.firstOrNull { it.name == node.asText() } else null }

    /** [convert]가 null을 돌려주면 형식 오류다. */
    private fun <T : Any> read(field: String, nullable: Boolean, convert: (JsonNode) -> T?): T? {
        val node = body.get(field) ?: return null
        if (node.isNull) {
            if (nullable) return null
            throw missing(field)
        }
        return convert(node) ?: throw PlmException.invalidInput(
            "입력값을 확인하세요.",
            Violation(ViolationCode.INVALID_FORMAT, "값의 형식이 올바르지 않습니다.", field),
        )
    }
}

internal fun emptyPatch() = PlmException.invalidInput(ViolationCode.REQUIRED, "body", "변경할 필드를 하나 이상 보내야 합니다.")
