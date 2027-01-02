package studio.plm.pdm.shared

/** 잘라 적을 때 처음 달라지는 곳 앞에 남기는 글자 수. */
private const val CONTEXT = 20

/**
 * 감사에 적을 긴 글의 전후 값. [max]자를 넘으면 일부만 적고 생략한 쪽에 `…`를 붙인다. 없는 값은 `-`다.
 *
 * 뒤쪽만 바뀐 글도 구별되도록, 처음 달라지는 곳이 [max]자 안에 없으면 양쪽을 그 조금 앞에서부터 적는다.
 */
internal fun auditExcerpts(before: String?, after: String?, max: Int): Pair<String, String> {
    val same = before.orEmpty().commonPrefixWith(after.orEmpty()).length
    val start = if (before == after || same + CONTEXT <= max) 0 else same - CONTEXT
    return excerpt(before, start, max) to excerpt(after, start, max)
}

private fun excerpt(value: String?, start: Int, max: Int): String {
    if (value == null) return "-"
    if (value.length <= max) return value
    val from = value.characterStart(start)
    val to = value.characterStart(minOf(from + max, value.length))
    return (if (from > 0) "…" else "") + value.substring(from, to) + if (to < value.length) "…" else ""
}

/** 서로게이트 쌍의 가운데를 가리키면 그 글자의 앞으로 옮긴다. */
private fun String.characterStart(index: Int) = if (index in 1..<length && this[index].isLowSurrogate()) index - 1 else index
