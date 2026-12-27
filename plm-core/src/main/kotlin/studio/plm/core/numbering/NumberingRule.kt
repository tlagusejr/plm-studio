package studio.plm.core.numbering

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.persistence.VersionedEntity
import java.time.LocalDate
import java.time.format.DateTimeFormatter

/** 번호를 발급할 수 있는 대상. [maxLength]는 완성된 번호의 상한이다. */
enum class NumberingTarget(val maxLength: Int) {
    PART(64),
    DOCUMENT(64),
    ECR(64),

    /** ECN이 앞에 `ECN-`를 붙인다. */
    ECO(60),
}

/** 번호에 넣는 업무 기준일. 이름을 DB와 API에 그대로 쓴다. */
@Suppress("EnumEntryName")
enum class NumberingDatePattern {
    NONE,
    yyyy,
    yyyyMM,
    yyyyMMdd,
    ;

    private val formatter: DateTimeFormatter? = if (name == "NONE") null else DateTimeFormatter.ofPattern(name)

    fun dateText(date: LocalDate): String? = formatter?.format(date)

    /** 순번을 새로 시작하는 단위. */
    fun periodKey(date: LocalDate): String = dateText(date) ?: "ALL"
}

/** `접두사 [구분자 날짜] 구분자 순번(0 채움)`. */
data class NumberingFormat(
    val prefix: String,
    val datePattern: NumberingDatePattern,
    val seqDigits: Int,
    val startValue: Long,
    val separator: String,
) {
    /** 자릿수에 들어가는 가장 큰 순번. */
    val maxValue: Long get() = "9".repeat(seqDigits).toLong()

    fun number(date: LocalDate, value: Long): String =
        listOfNotNull(prefix, datePattern.dateText(date), value.toString().padStart(seqDigits, '0')).joinToString(separator)

    /** 저장하기 전에 확인한다. 통과한 규칙이 만드는 번호는 항상 PDM 번호 형식에 맞는다. */
    fun requireValid(target: NumberingTarget) {
        if (!PREFIX.matches(prefix)) {
            invalid(ViolationCode.INVALID_FORMAT, "prefix", "접두사는 영문 대문자·숫자로 시작하는 영문 대문자·숫자·._- 1~20자입니다.")
        }
        if (seqDigits !in 1..MAX_DIGITS) invalid(ViolationCode.OUT_OF_RANGE, "seqDigits", "순번 자릿수는 1~${MAX_DIGITS}입니다.")
        if (separator !in SEPARATORS) invalid(ViolationCode.INVALID_FORMAT, "separator", "구분자는 빈 값, -, _, . 중 하나입니다.")
        if (startValue !in 1..maxValue) invalid(ViolationCode.OUT_OF_RANGE, "startValue", "시작값은 1부터 $maxValue 까지입니다.")
        // 길이는 날짜와 순번의 값에 따라 달라지지 않는다.
        requireNumber(target, number(LocalDate.of(2000, 1, 1), maxValue))
    }

    companion object {
        private const val MAX_DIGITS = 9
        private val PREFIX = Regex("[A-Z0-9][A-Z0-9._-]{0,19}")
        private val SEPARATORS = setOf("", "-", "_", ".")
        private val NUMBER = Regex("[A-Z0-9][A-Z0-9._-]{0,63}")

        fun requireNumber(target: NumberingTarget, number: String) {
            if (!NUMBER.matches(number) || number.length > target.maxLength) {
                invalid(ViolationCode.OUT_OF_RANGE, "prefix", "완성된 번호는 ${target.maxLength}자 이하여야 합니다.")
            }
        }

        private fun invalid(code: ViolationCode, field: String, message: String): Nothing =
            throw PlmException.invalidInput(code, field, message)
    }
}

/** 대상과 적용 범위는 만든 뒤 바뀌지 않는다. [scopeId]가 null이면 전역 규칙이다. */
@Entity
@Table(name = "core_numbering_rule")
class NumberingRule(
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "target_type", length = 32, nullable = false, updatable = false)
    val targetType: NumberingTarget,
    @Column(name = "scope_id", length = 36, updatable = false)
    val scopeId: String?,
    format: NumberingFormat,
    active: Boolean,
) : VersionedEntity() {
    @Column(name = "prefix", length = 20, nullable = false)
    var prefix: String = format.prefix
        protected set

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "date_pattern", length = 16, nullable = false)
    var datePattern: NumberingDatePattern = format.datePattern
        protected set

    @Column(name = "seq_digits", nullable = false)
    var seqDigits: Int = format.seqDigits
        protected set

    @Column(name = "start_value", nullable = false)
    var startValue: Long = format.startValue
        protected set

    @Column(name = "number_separator", length = 1, nullable = false)
    var separator: String = format.separator
        protected set

    @Column(name = "active", nullable = false)
    var active: Boolean = active
        protected set

    @Column(name = "active_key", length = 80, unique = true)
    var activeKey: String? = if (active) keyOf(targetType, scopeId) else null
        protected set

    fun format() = NumberingFormat(prefix, datePattern, seqDigits, startValue, separator)

    fun update(format: NumberingFormat, active: Boolean) {
        prefix = format.prefix
        datePattern = format.datePattern
        seqDigits = format.seqDigits
        startValue = format.startValue
        separator = format.separator
        this.active = active
        activeKey = if (active) keyOf(targetType, scopeId) else null
    }

    companion object {
        fun keyOf(target: NumberingTarget, scopeId: String?): String = "$target/${scopeId ?: "*"}"
    }
}

interface NumberingRuleRepository : JpaRepository<NumberingRule, String> {
    @Query("select r.id from NumberingRule r where r.activeKey = :activeKey")
    fun findIdByActiveKey(activeKey: String): String?

    /** PK 한 건만 잠근다. 규칙 변경과 번호 발급이 모두 이 행에서 차례를 기다린다. */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select r from NumberingRule r where r.id = :id")
    fun findByIdForUpdate(id: String): NumberingRule?
}
