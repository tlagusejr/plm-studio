package studio.plm.pdm.bom

import studio.plm.pdm.api.BomLineView

/**
 * BOM 저장 전후의 차이를 감사 기록 한 쌍으로 요약한다. 바뀐 라인의 바뀐 항목만 적는다.
 *
 * 감사 상태 열의 길이가 정해져 있어 넘치면 앞에서부터 담고 남은 라인 수를 `외 N건`으로 적는다.
 */
internal data class BomChangeSummary(val before: String, val after: String) {
    companion object {
        /** `core_audit_log`의 상태 열 1000자에서 `외 N건`을 적을 자리를 뺀 길이. */
        private const val MAX_LENGTH = 980
        private const val MAX_VALUE_LENGTH = 60

        fun of(
            beforeRootRevisionId: String,
            before: List<BomLineView>,
            afterRootRevisionId: String,
            after: List<BomLineView>,
        ): BomChangeSummary {
            val changes = mutableListOf<Pair<String?, String?>>()
            if (beforeRootRevisionId != afterRootRevisionId) {
                changes += "rootPartRevision=$beforeRootRevisionId" to "rootPartRevision=$afterRootRevisionId"
            }
            val oldLines = before.associateBy { it.lineKey }
            val newLines = after.associateBy { it.lineKey }
            val ordered = (before + after).distinctBy { it.lineKey }.sortedWith(compareBy({ it.sortNo }, { it.lineKey }))
            ordered.mapNotNullTo(changes) { line -> change(oldLines[line.lineKey], newLines[line.lineKey]) }

            val oldText = StringBuilder("lines=${before.size}")
            val newText = StringBuilder("lines=${after.size}")
            var written = 0
            for ((old, new) in changes) {
                if (oldText.length + (old?.length ?: 0) + 2 > MAX_LENGTH || newText.length + (new?.length ?: 0) + 2 > MAX_LENGTH) break
                old?.let { oldText.append("; ").append(it) }
                new?.let { newText.append("; ").append(it) }
                written++
            }
            val rest = changes.size - written
            if (rest > 0) {
                oldText.append(" 외 ${rest}건")
                newText.append(" 외 ${rest}건")
            }
            return BomChangeSummary(oldText.toString(), newText.toString())
        }

        /** 추가된 라인은 after에만, 빠진 라인은 before에만 적는다. 바뀐 것이 없으면 null이다. */
        private fun change(old: BomLineView?, new: BomLineView?): Pair<String?, String?>? {
            val oldFields = old?.let(::fields)
            val newFields = new?.let(::fields)
            val changed = (oldFields ?: newFields).orEmpty().keys.filter { oldFields?.get(it) != newFields?.get(it) }
            if (changed.isEmpty()) return null
            return old?.let { describe(it, oldFields.orEmpty(), changed) } to new?.let { describe(it, newFields.orEmpty(), changed) }
        }

        private fun describe(line: BomLineView, fields: Map<String, String?>, keys: List<String>) =
            "${line.childPartNumber}#${line.sortNo}(${keys.joinToString(",") { "$it=${shorten(fields[it])}" }})"

        /** 긴 비고는 앞부분만 적는다. 바뀌었는지는 자르기 전 값으로 비교한다. */
        private fun shorten(value: String?) = when {
            value == null -> "-"
            value.length > MAX_VALUE_LENGTH -> value.take(MAX_VALUE_LENGTH) + "…"
            else -> value
        }

        private fun fields(line: BomLineView): Map<String, String?> = linkedMapOf(
            "part" to line.childPartNumber,
            "revision" to "${line.childPartRevisionLabel}.${line.childPartIteration}",
            "childBomRevision" to line.childBomRevisionId,
            "quantity" to line.quantity,
            "unit" to line.unit,
            "sortNo" to line.sortNo.toString(),
            "note" to line.note,
        )
    }
}
