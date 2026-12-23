package studio.plm.pdm.change

import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PdmNumbers
import studio.plm.pdm.api.PdmRefs

// ECO 직접 생성과 승인된 ECR에서의 생성이 함께 쓴다. 범위 잠금·버전은 호출자의 책임이라 쓰기당 버전은 1만 오른다.

private const val MAX_ECO_NUMBER_LENGTH = 60

/** ECN 접두사를 붙여도 64자를 넘지 않는 정규화한 ECO 번호. */
internal fun requireEcoNumber(raw: String): String {
    val value = PdmNumbers.normalize(raw, "number")
    if (value.length > MAX_ECO_NUMBER_LENGTH) {
        throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "number", "ECO 번호는 ${MAX_ECO_NUMBER_LENGTH}자 이하입니다.")
    }
    return value
}

/** 검증을 마친 값으로 빈 ECO 초안을 만들고 감사 기록을 남긴다. 번호가 이미 있으면 409 DUPLICATE다. */
internal fun PdmEcoRepository.insertDraft(
    audit: AuditLogService,
    scopeId: String,
    number: String,
    title: String,
    reason: String?,
    actor: Actor,
): PdmEco {
    if (existsByScopeIdAndNumber(scopeId, number)) throw PlmException.duplicate("이미 사용 중인 ECO 번호입니다.")
    val eco = saveAndFlush(PdmEco(scopeId, number, title, reason, actor.userId))
    audit.record(actor.userId, PdmRefs.scope(scopeId), PdmRefs.ref(PdmRefs.ECO, eco.id), "PDM_ECO_CREATED", afterState = number)
    return eco
}
