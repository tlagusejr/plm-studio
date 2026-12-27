package studio.plm.core.numbering

import jakarta.persistence.Column
import jakarta.persistence.Embeddable
import jakarta.persistence.EmbeddedId
import jakarta.persistence.Entity
import jakarta.persistence.Table
import org.springframework.data.jpa.repository.JpaRepository
import java.io.Serializable
import java.time.Instant

@Embeddable
data class NumberingSequenceId(
    @Column(name = "rule_id", length = 36, nullable = false, updatable = false)
    val ruleId: String,
    @Column(name = "period_key", length = 16, nullable = false, updatable = false)
    val periodKey: String,
) : Serializable

/**
 * 규칙의 기간별 다음 순번. 규칙 행을 잠근 트랜잭션만 읽고 쓰므로 버전을 두지 않는다.
 *
 * 값은 늘기만 한다. 행이 있으면 그 기간에 번호를 발급한 적이 있다는 뜻이다.
 */
@Entity
@Table(name = "core_numbering_sequence")
class NumberingSequence(
    @EmbeddedId
    val id: NumberingSequenceId,
    nextValue: Long,
    updatedAt: Instant,
) {
    @Column(name = "next_value", nullable = false)
    var nextValue: Long = nextValue
        protected set

    @Column(name = "updated_at", nullable = false)
    var updatedAt: Instant = updatedAt
        protected set

    fun advanceTo(nextValue: Long, at: Instant) {
        check(nextValue > this.nextValue) { "순번은 늘기만 합니다." }
        this.nextValue = nextValue
        updatedAt = at
    }
}

interface NumberingSequenceRepository : JpaRepository<NumberingSequence, NumberingSequenceId> {
    fun findAllByIdPeriodKeyIn(periodKeys: Collection<String>): List<NumberingSequence>
}
