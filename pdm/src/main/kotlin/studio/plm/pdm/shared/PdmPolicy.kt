package studio.plm.pdm.shared

import org.slf4j.LoggerFactory
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.context.event.EventListener
import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.pdm.api.PdmNumbers
import studio.plm.pdm.api.PdmScopePolicies

/**
 * 검토가 끝난 범위에서만 켜는 선택 정책. 모두 비어 있는 것이 기본값이며 그때의 동작은 정책이 없던 때와 같다.
 *
 * 값은 범위 코드 목록이고 `*`는 모든 범위다. 바꾸면 재시작해야 한다.
 *
 * @property requiredFileScopes 체크인한 파일이 없는 문서의 상신과 최종 승인을 막는 범위.
 * @property checkoutRecoveryScopes MANAGER가 다른 사람의 체크아웃 한 건을 사유와 함께 풀 수 있는 범위.
 * @property ecoCancelScopes 쓰지 않은 ECO 초안을 취소할 수 있는 범위. 별도 마이그레이션이 먼저 필요하다.
 */
@ConfigurationProperties("plm.pdm.policy")
data class PdmPolicyProperties(
    val requiredFileScopes: List<String> = emptyList(),
    val checkoutRecoveryScopes: List<String> = emptyList(),
    val ecoCancelScopes: List<String> = emptyList(),
)

/** 범위별 정책의 단일 판정. 목록이 비어 있으면 범위를 조회하지 않는다. */
@Component
class PdmPolicies(properties: PdmPolicyProperties, private val scopes: PdmScopeRepository) {
    private val log = LoggerFactory.getLogger(javaClass)
    private val requiredFile = codes("required-file-scopes", properties.requiredFileScopes)
    private val checkoutRecovery = codes("checkout-recovery-scopes", properties.checkoutRecoveryScopes)
    private val ecoCancel = codes("eco-cancel-scopes", properties.ecoCancelScopes)

    val anyEcoCancel: Boolean get() = ecoCancel.isNotEmpty()

    fun forCode(code: String) = PdmScopePolicies(
        documentFileRequired = requiredFile.covers(code),
        checkoutRecovery = checkoutRecovery.covers(code),
        ecoCancellation = ecoCancel.covers(code),
    )

    fun documentFileRequired(scopeId: String): Boolean = requiredFile.coversScope(scopeId)

    fun checkoutRecovery(scopeId: String): Boolean = checkoutRecovery.coversScope(scopeId)

    fun ecoCancellation(scopeId: String): Boolean = ecoCancel.coversScope(scopeId)

    /**
     * 형식은 맞지만 없는 범위 코드를 알린다. 범위는 나중에 만들 수 있으므로 기동은 막지 않는다.
     *
     * 데모 시드가 만드는 범위까지 본 뒤에 판단하도록 기동이 끝난 다음 확인한다. 이때 예외가 나가면 서버가 멈추므로
     * 조회에 실패하면 확인하지 못했다고만 알린다. 예외 문구에는 SQL이나 접속 정보가 들어갈 수 있어 종류만 적는다.
     */
    @EventListener(ApplicationReadyEvent::class)
    fun warnUnknownCodes() {
        try {
            findUnknownCodes()
        } catch (e: RuntimeException) {
            log.warn("plm.pdm.policy에 적힌 범위 코드가 있는지 확인하지 못했습니다. 서버는 계속 기동합니다. error={}", e.javaClass.simpleName)
            return
        }.forEach { (name, code) ->
            log.warn(
                "plm.pdm.policy.{}에 적힌 코드의 범위가 없습니다. 오타인지 확인하세요. 이 코드로 범위를 만들면 정책이 적용됩니다. code={}",
                name, code,
            )
        }
    }

    /** 설정 이름과 그 설정에 적힌 없는 범위 코드. */
    private fun findUnknownCodes(): List<Pair<String, String>> =
        listOf(
            "required-file-scopes" to requiredFile,
            "checkout-recovery-scopes" to checkoutRecovery,
            "eco-cancel-scopes" to ecoCancel,
        ).flatMap { (name, codes) -> codes.filter { it != ALL && !scopes.existsByCode(it) }.map { name to it } }

    private fun Set<String>.covers(code: String) = ALL in this || code in this

    private fun Set<String>.coversScope(scopeId: String): Boolean {
        if (isEmpty()) return false
        if (ALL in this) return true
        return scopes.findById(scopeId).map { it.code in this }.orElse(false)
    }

    private companion object {
        const val ALL = "*"

        /** 오타가 조용히 정책을 끄지 않도록 형식이 틀린 값은 기동을 막는다. */
        fun codes(name: String, values: List<String>): Set<String> = values.map { value ->
            if (value.trim() == ALL) return@map ALL
            try {
                PdmNumbers.normalize(value, name)
            } catch (_: PlmException) {
                throw IllegalStateException("plm.pdm.policy.$name 에 올바르지 않은 범위 코드가 있습니다.")
            }
        }.toSet()
    }
}
