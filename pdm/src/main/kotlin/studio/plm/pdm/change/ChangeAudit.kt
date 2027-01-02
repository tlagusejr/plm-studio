package studio.plm.pdm.change

import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import studio.plm.pdm.shared.PdmReleaseCoordinator
import studio.plm.pdm.shared.auditExcerpts

/** `core_audit_log`의 상태 열 1000자에서 `외 N건`을 적을 자리를 뺀 길이. */
private const val MAX_LENGTH = 980
private const val MAX_REASON_LENGTH = 300

/** ECO·ECR 초안에서 저장으로 바뀌는 값. */
internal data class ChangeContent(val title: String, val reason: String?, val targets: List<ReleaseItem>)

/**
 * ECO·ECR 저장 전후의 제목·사유·대상을 감사 기록 한 쌍으로 적는다.
 *
 * 다 담지 못하면 남은 대상 수를 `외 N건`으로 적는다. 이때도 바뀐 대상이 남도록 한쪽에만 있는 대상을 앞에 둔다.
 */
internal fun PdmReleaseCoordinator.auditStates(scopeId: String, before: ChangeContent, after: ChangeContent): Pair<String, String> {
    val described = describe(scopeId, before.targets + after.targets)
    val (oldReason, newReason) = auditExcerpts(before.reason, after.reason, MAX_REASON_LENGTH)
    val kept = before.targets.toSet() intersect after.targets.toSet()
    fun text(content: ChangeContent, reason: String): String {
        val text = StringBuilder("title=${content.title},reason=$reason,items=${content.targets.size}")
        var written = 0
        for (target in content.targets.sortedBy { it in kept }) {
            val label = target.label(described)
            if (text.length + label.length + 2 > MAX_LENGTH) break
            text.append(if (written == 0) ": " else ", ").append(label)
            written++
        }
        val rest = content.targets.size - written
        if (rest > 0) text.append(" 외 ${rest}건")
        return text.toString()
    }
    return text(before, oldReason) to text(after, newReason)
}

/** `PART:P-100(A.1->B.1)`. BOM은 유형 대신 용도를 적는다. 표시 정보가 사라진 대상과 개정은 ID로 남긴다. */
private fun ReleaseItem.label(described: Map<String, ReleaseRevisionInfo>): String {
    val info = described[toRevisionId]
    fun revision(id: String) = described[id]?.let { "${it.revisionLabel}.${it.iteration}" } ?: id
    return "${info?.usage ?: entityType}:${info?.number ?: entityId}(" +
        listOfNotNull(fromRevisionId, toRevisionId).joinToString("->", transform = ::revision) + ")"
}
