package studio.plm.core.audit

import jakarta.persistence.EntityManager
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.auth.AuthService
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.core.user.requireAdmin
import java.time.Instant
import java.time.format.DateTimeParseException

/** 요청에서 받은 그대로의 검색 조건. 없는 조건은 null이며, 형식은 관리자 확인 뒤 [AuditSearchService]가 검사한다. */
data class AuditSearchFilter(
    val actorId: String? = null,
    val module: String? = null,
    val action: String? = null,
    val traceId: String? = null,
    val from: String? = null,
    val to: String? = null,
    val limit: String? = null,
)

/** 검색과 CSV의 한 행. 상태 필드에는 서버가 정한 코드만 담고 사용자 입력이 섞일 수 있는 전문은 비운다. */
data class AuditSearchItem(
    val id: String,
    val actorId: String,
    val action: String,
    val scopeModule: String,
    val scopeId: String,
    val subjectRef: ExternalArtifactRef,
    val beforeState: String?,
    val afterState: String?,
    val occurredAt: Instant,
    val traceId: String?,
)

data class AuditSearchResult(val items: List<AuditSearchItem>, val limit: Int)

/** ADMIN의 감사 검색. 화면 검색과 CSV가 같은 메서드를 쓰므로 범위·정렬·상한이 항상 같다. */
@Service
class AuditSearchService(private val em: EntityManager) {

    @Transactional(readOnly = true)
    fun search(actor: Actor, filter: AuditSearchFilter): AuditSearchResult {
        actor.requireAdmin()
        val limit = limitOf(filter.limit)
        val module = filter.module?.also {
            if (it !in MODULES) throw invalid("module", "모듈은 ${MODULES.joinToString()} 중 하나입니다.")
        }
        val from = instantOf("from", filter.from)
        val to = instantOf("to", filter.to)
        if (from != null && to != null && from >= to) {
            throw PlmException.invalidInput(ViolationCode.INVALID_DATE_RANGE, "to", "종료 시각은 시작 시각보다 늦어야 합니다.")
        }

        val where = mutableListOf<String>()
        val params = mutableMapOf<String, Any>()
        fun condition(jpql: String, name: String, value: Any) {
            where += jpql
            params[name] = value
        }
        if (module == null) condition("l.scopeModule in :modules", "modules", MODULES) else condition("l.scopeModule = :module", "module", module)
        if (module == null || module == ModuleCodes.CORE) {
            // 인증 감사는 허용한 두 행위만 읽는다. 조건으로 다른 행위를 지정해도 이 제한과 AND라서 나오지 않는다.
            condition("(l.scopeModule <> :core or l.scopeId <> :authScope or l.action in :authActions)", "authActions", AUTH_ACTIONS)
            params["core"] = ModuleCodes.CORE
            params["authScope"] = AuthService.AUTH_SCOPE.id
        }
        mapOf("actorId" to filter.actorId, "action" to filter.action, "traceId" to filter.traceId).forEach { (field, value) ->
            if (value == null) return@forEach
            if (value.isBlank()) throw invalid(field, "빈 값으로는 검색할 수 없습니다.")
            // MySQL의 =는 대소문자를 구분하지 않는다. =로 인덱스를 타고, 대소문자를 구분하는 replace로 완전 일치만 남긴다.
            condition("l.$field = :$field and replace(l.$field, :$field, '') = ''", field, value)
        }
        from?.let { condition("l.occurredAt >= :from", "from", it) }
        to?.let { condition("l.occurredAt < :to", "to", it) }

        val query = em.createQuery(
            "select l from CoreAuditLog l where ${where.joinToString(" and ")} order by l.occurredAt desc, l.id desc",
            CoreAuditLog::class.java,
        )
        params.forEach(query::setParameter)
        return AuditSearchResult(query.setMaxResults(limit).resultList.map(::item), limit)
    }

    private fun item(log: CoreAuditLog): AuditSearchItem {
        val scope = log.scopeRef
        val view = log.toView(includeState = scope.module == ModuleCodes.CORE && log.action in STATE_CODE_ACTIONS)
        return AuditSearchItem(
            id = view.id,
            actorId = view.actorId,
            action = view.action,
            scopeModule = scope.module,
            scopeId = scope.id,
            subjectRef = view.subjectRef,
            beforeState = view.beforeState?.takeIf { it in STATE_CODES },
            afterState = view.afterState?.takeIf { it in STATE_CODES },
            occurredAt = view.occurredAt,
            traceId = view.traceId,
        )
    }

    private fun limitOf(raw: String?): Int {
        if (raw == null) return AuditLogService.DEFAULT_LIMIT
        if (!raw.matches(DIGITS)) throw invalid("limit", "limit은 정수여야 합니다.")
        return raw.toIntOrNull()?.takeIf { it in 1..AuditLogService.MAX_LIMIT }
            ?: throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "limit", "limit은 1~${AuditLogService.MAX_LIMIT}입니다.")
    }

    /** 저장 정밀도는 마이크로초다. 더 세밀한 값은 DB에서 반올림돼 from·to 경계가 달라지므로 거부한다. */
    private fun instantOf(field: String, raw: String?): Instant? {
        if (raw == null) return null
        if (!raw.matches(UTC_TIME)) throw invalid(field, UTC_MESSAGE)
        return try {
            Instant.parse(raw)
        } catch (_: DateTimeParseException) {
            throw invalid(field, UTC_MESSAGE)
        }
    }

    private fun invalid(field: String, message: String) = PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, message)

    private companion object {
        val MODULES = listOf(ModuleCodes.CORE, ModuleCodes.PMS, ModuleCodes.PDM)
        val AUTH_ACTIONS = setOf(AuthService.ACTION_INITIAL_PASSWORD_SET, AuthService.ACTION_PASSWORD_RESET)

        /** 상태가 고정된 코드뿐인 행위. 다른 행위의 상태에는 이름·설정값 같은 입력이 들어 있다. */
        val STATE_CODE_ACTIONS = setOf("USER_ROLE_CHANGED", "USER_DEACTIVATED", "USER_REACTIVATED")
        val STATE_CODES = setOf("ADMIN", "USER", "ACTIVE", "INACTIVE")
        val DIGITS = Regex("-?[0-9]+")

        /** Instant.parse는 23:59:60을 59초로, 24:00:00을 다음 날 0시로 바꾸므로 시·분·초를 먼저 제한한다. 없는 날짜는 Instant.parse가 거부한다. */
        val UTC_TIME = Regex("[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]{1,6})?Z")
        const val UTC_MESSAGE = "시각은 끝이 Z인 UTC ISO-8601입니다(예: 2026-12-27T00:00:00Z). 실제 있는 날짜와 00:00:00~23:59:59만 받으며 소수 초는 6자리까지 쓸 수 있습니다."
    }
}
