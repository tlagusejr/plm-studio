package studio.plm.core.numbering

import jakarta.persistence.EntityManager
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.event.TransactionGuard
import studio.plm.core.time.BusinessCalendar
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.requireAdmin
import java.time.Clock
import java.time.LocalDate

data class NumberingRuleView(
    val id: String,
    val targetType: NumberingTarget,
    /** null이면 전역 규칙이다. */
    val scopeId: String?,
    val prefix: String,
    val datePattern: NumberingDatePattern,
    val seqDigits: Int,
    val startValue: Long,
    val separator: String,
    val active: Boolean,
    val version: Long,
    /** 지금 발급하면 받을 번호. 순번이 자릿수를 넘었으면 null이다. 조회는 순번을 소모하지 않는다. */
    val nextNumber: String?,
    /** 이미 발급한 적이 있는 날짜 형식별 현재 기간의 다음 순번. 시작값과 비교해 큰 쪽을 발급한다. */
    val nextValues: Map<NumberingDatePattern, Long>,
)

data class NumberingRuleList(
    /** 번호의 날짜와 기간을 정하는 업무 기준일. */
    val businessDate: LocalDate,
    val items: List<NumberingRuleView>,
)

/** 수정할 때 대상과 적용 범위가 지금과 같은지 확인하는 값. 보내지 않은 항목은 null이다. */
data class NumberingRuleIdentity(val targetType: NumberingTarget?, val scope: SentScope?) {
    data class SentScope(val scopeId: String?)
}

/** [startValue]와 [active]가 null이면 추가는 기본값(1, 활성), 수정은 지금 값을 쓴다. */
data class NumberingRuleInput(
    val prefix: String,
    val datePattern: NumberingDatePattern,
    val seqDigits: Int,
    val startValue: Long?,
    val separator: String,
    val active: Boolean?,
)

/**
 * 채번 규칙 관리와 번호 발급.
 *
 * PDM 범위의 존재와 편집 역할은 plm-app이 먼저 확인한다. 발급한 번호는 바로 소비되며 되돌리지 않는다.
 */
@Service
class NumberingService(
    private val rules: NumberingRuleRepository,
    private val sequences: NumberingSequenceRepository,
    private val users: CoreUserRepository,
    private val audit: AuditLogService,
    private val calendar: BusinessCalendar,
    private val clock: Clock,
    private val em: EntityManager,
    transactionManager: PlatformTransactionManager,
) {
    private val tx = TransactionTemplate(transactionManager)

    @Transactional(readOnly = true)
    fun list(actor: Actor): NumberingRuleList {
        actor.requireAdmin()
        val today = calendar.today()
        val issued = sequences.findAllByIdPeriodKeyIn(NumberingDatePattern.entries.map { it.periodKey(today) })
            .groupBy { it.id.ruleId }
        val order = compareBy<NumberingRule>({ it.targetType }, { it.scopeId != null }, { it.scopeId }, { !it.active }, { it.createdAt }, { it.id })
        return NumberingRuleList(today, rules.findAll().sortedWith(order).map { it.toView(today, issued[it.id].orEmpty()) })
    }

    /** 호출자가 [scopeId]의 존재를 먼저 확인한다. */
    fun create(actor: Actor, targetType: NumberingTarget, scopeId: String?, input: NumberingRuleInput): NumberingRuleView = write(actor) {
        val format = input.format(startValue = 1)
        format.requireValid(targetType)
        val rule = NumberingRule(targetType, scopeId, format, input.active ?: true)
        requireFree(rule.activeKey)
        rules.saveAndFlush(rule)
        record(actor, rule, "CREATED", null, rule.summary())
        rule
    }

    fun update(actor: Actor, ruleId: String, expectedVersion: Long, identity: NumberingRuleIdentity, input: NumberingRuleInput): NumberingRuleView =
        write(actor) {
            val rule = EntityIds.findCanonical(ruleId, rules::findByIdForUpdate) ?: throw PlmException.notFound("채번 규칙을 찾을 수 없습니다.")
            if (rule.version != expectedVersion) throw PlmException.staleVersion()
            if (identity.targetType != null && identity.targetType != rule.targetType) readOnly("targetType")
            if (identity.scope != null && identity.scope.scopeId != rule.scopeId) readOnly("scopeId")
            val format = input.format(startValue = rule.startValue)
            format.requireValid(rule.targetType)
            val wasActive = rule.active
            val before = rule.summary()
            val active = input.active ?: wasActive
            if (active && !wasActive) requireFree(NumberingRule.keyOf(rule.targetType, rule.scopeId))
            rule.update(format, active)
            rules.flush()
            if (rule.version != expectedVersion) {
                val action = when {
                    wasActive == active -> "UPDATED"
                    active -> "REACTIVATED"
                    else -> "DEACTIVATED"
                }
                record(actor, rule, action, before, rule.summary())
            }
            rule
        }

    /**
     * 다음 번호를 발급한다. 범위 규칙이 있으면 그것을, 없으면 전역 규칙을 쓴다.
     *
     * 규칙은 트랜잭션 밖에서 고른다. 트랜잭션의 첫 SQL은 규칙 행의 잠금이어야 한다. 앞에서 일반 조회를 하면 MySQL
     * REPEATABLE READ가 그 시점의 순번을 계속 보여 준다. 없을 수 있는 순번 행은 잠그지 않는다. 갭 잠금끼리 교착할 수 있다.
     */
    fun issue(targetType: NumberingTarget, scopeId: String): String {
        TransactionGuard.requireInactive("번호 발급")
        val ruleId = rules.findIdByActiveKey(NumberingRule.keyOf(targetType, scopeId))
            ?: rules.findIdByActiveKey(NumberingRule.keyOf(targetType, null))
            ?: throw noRule()
        return checkNotNull(tx.execute { issueLocked(ruleId) })
    }

    private fun issueLocked(ruleId: String): String {
        val rule = rules.findByIdForUpdate(ruleId)?.takeIf { it.active } ?: throw noRule()
        val format = rule.format()
        val today = calendar.today()
        val id = NumberingSequenceId(ruleId, format.datePattern.periodKey(today))
        val sequence = em.find(NumberingSequence::class.java, id)
        val value = maxOf(format.startValue, sequence?.nextValue ?: 0)
        if (value > format.maxValue) {
            throw PlmException.invalidTransition("이 기간의 순번이 자릿수를 넘어 더 발급할 수 없습니다. 번호를 직접 입력하거나 관리자에게 자릿수 변경을 요청하세요.")
        }
        val now = clock.nowUtc()
        if (sequence == null) em.persist(NumberingSequence(id, value + 1, now)) else sequence.advanceTo(value + 1, now)
        return format.number(today, value)
    }

    /**
     * 요청자의 사용자 행, 규칙 행 순서로 잠근다. 새 트랜잭션에서 실행해 잠그기 전에 읽은 값이 남지 않게 한다.
     */
    private fun write(actor: Actor, block: () -> NumberingRule): NumberingRuleView {
        actor.requireAdmin()
        TransactionGuard.requireInactive("채번 규칙 변경")
        return checkNotNull(
            tx.execute {
                val requester = users.findByIdForUpdate(actor.userId)
                if (requester == null || !requester.active || requester.systemRole != SystemRole.ADMIN) throw PlmException.forbidden()
                val rule = block()
                val today = calendar.today()
                val periods = NumberingDatePattern.entries.map { NumberingSequenceId(rule.id, it.periodKey(today)) }
                rule.toView(today, sequences.findAllById(periods))
            },
        )
    }

    /** 이해하기 쉬운 안내를 위한 확인이다. 동시에 만든 규칙은 active_key의 UNIQUE가 막는다. */
    private fun requireFree(activeKey: String?) {
        if (activeKey != null && rules.findIdByActiveKey(activeKey) != null) {
            throw PlmException.duplicate("같은 대상과 적용 범위에 활성 규칙이 이미 있습니다.")
        }
    }

    private fun readOnly(field: String): Nothing =
        throw PlmException.invalidInput(ViolationCode.DERIVED_FIELD_READ_ONLY, field, "대상과 적용 범위는 바꿀 수 없습니다.")

    private fun noRule() = PlmException.notFound("적용할 활성 채번 규칙이 없습니다. 번호를 직접 입력하세요.")

    private fun NumberingRuleInput.format(startValue: Long) =
        NumberingFormat(prefix, datePattern, seqDigits, this.startValue ?: startValue, separator)

    /** 입력한 접두사 같은 원문은 감사에 남기지 않는다. */
    private fun NumberingRule.summary() = "$targetType, ${if (scopeId == null) "GLOBAL" else "SCOPE"}, active=$active, v$version"

    private fun NumberingRule.toView(today: LocalDate, issued: List<NumberingSequence>): NumberingRuleView {
        val format = format()
        val byPeriod = issued.associate { it.id.periodKey to it.nextValue }
        val nextValues = NumberingDatePattern.entries.mapNotNull { p -> byPeriod[p.periodKey(today)]?.let { p to it } }.toMap()
        val next = maxOf(startValue, nextValues[datePattern] ?: 0)
        return NumberingRuleView(
            id, targetType, scopeId, prefix, datePattern, seqDigits, startValue, separator, active, checkNotNull(version),
            if (next > format.maxValue) null else format.number(today, next), nextValues,
        )
    }

    private fun record(actor: Actor, rule: NumberingRule, action: String, before: String?, after: String) =
        audit.record(actor.userId, SCOPE, ExternalArtifactRef(ModuleCodes.CORE, RULE, rule.id), "${RULE}_$action", before, after)

    companion object {
        val SCOPE = ScopeRef(ModuleCodes.CORE, "NUMBERING")
        private const val RULE = "NUMBERING_RULE"
    }
}
