package studio.plm.pdm.shared

import org.springframework.beans.factory.SmartInitializingSingleton
import org.springframework.jdbc.BadSqlGrammarException
import org.springframework.jdbc.core.RowMapper
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.pdm.api.PdmRefs
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import javax.sql.DataSource

/** ECO 취소 기록 한 건. 취소할 때의 ECR 연결을 그대로 보존한다. */
data class EcoCancellation(
    val ecoId: String,
    val ecoNumber: String,
    val ecrId: String?,
    val reason: String,
    val cancelledBy: String,
    val cancelledAt: Instant,
)

/**
 * 선택 마이그레이션(docs/pdm/optional/eco-cancel)이 만드는 `pdm_eco_cancellation`의 추가·조회.
 *
 * 기본 배포에는 이 테이블이 없으므로 엔티티로 두지 않는다(스키마 검증이 기동을 막는다). 테이블이 없으면 조회는 질의 없이 비어 있다.
 * 정책을 다시 꺼도 이미 취소한 기록은 계속 보인다.
 */
@Component
class EcoCancellations(dataSource: DataSource, private val policies: PdmPolicies) : SmartInitializingSingleton {
    private val jdbc = JdbcClient.create(dataSource)

    @Volatile
    private var available = false

    /** 마이그레이션이 끝난 뒤 한 번 확인한다. 테이블 없이 정책만 켠 설정은 첫 취소가 아니라 기동에서 막는다. */
    override fun afterSingletonsInstantiated() {
        available = try {
            jdbc.sql("select eco_id from pdm_eco_cancellation where 1 = 0").query(String::class.java).list()
            true
        } catch (_: BadSqlGrammarException) {
            false
        }
        check(available || !policies.anyEcoCancel) {
            "plm.pdm.policy.eco-cancel-scopes를 켜려면 docs/pdm/optional/eco-cancel의 마이그레이션을 먼저 적용하세요."
        }
    }

    fun findAll(ecoIds: Collection<String>): Map<String, EcoCancellation> = read("c.eco_id", ecoIds).associateBy { it.ecoId }

    fun findAllByEcr(ecrIds: Collection<String>): Map<String, List<EcoCancellation>> = read("c.ecr_id", ecrIds).groupBy { it.ecrId!! }

    @Transactional(propagation = Propagation.MANDATORY)
    fun add(ecoId: String, ecrId: String?, reason: String, actorId: String, at: Instant) {
        val added = jdbc.sql(
            """
            insert into pdm_eco_cancellation (eco_id, ecr_id, reason, cancelled_by, cancelled_at)
            values (:ecoId, :ecrId, :reason, :actorId, :at)
            """,
        )
            .param("ecoId", ecoId).param("ecrId", ecrId).param("reason", reason)
            .param("actorId", actorId).param("at", LocalDateTime.ofInstant(at, ZoneOffset.UTC))
            .update()
        check(added == 1)
    }

    /** 다른 모듈의 객체가 이 ECO를 가리키는지. 어느 프로젝트인지는 알리지 않는다. */
    fun isLinked(ecoId: String): Boolean =
        jdbc.sql("select count(*) from core_module_link where target_module = 'PDM' and target_type = :type and target_id = :id")
            .param("type", PdmRefs.ECO).param("id", ecoId)
            .query(Long::class.java).single() > 0

    private fun read(column: String, ids: Collection<String>): List<EcoCancellation> {
        if (!available || ids.isEmpty()) return emptyList()
        // column은 위의 두 상수뿐이다.
        return ids.distinct().chunked(MAX_IDS).flatMap { chunk ->
            jdbc.sql(
                """
                select c.eco_id, e.number, c.ecr_id, c.reason, c.cancelled_by, c.cancelled_at
                from pdm_eco_cancellation c join pdm_eco e on e.id = c.eco_id
                where $column in (:ids)
                order by c.cancelled_at, c.eco_id
                """,
            ).param("ids", chunk).query(
                RowMapper { row, _ ->
                    EcoCancellation(
                        ecoId = row.getString(1),
                        ecoNumber = row.getString(2),
                        ecrId = row.getString(3),
                        reason = row.getString(4),
                        cancelledBy = row.getString(5),
                        cancelledAt = row.getObject(6, LocalDateTime::class.java).toInstant(ZoneOffset.UTC),
                    )
                },
            ).list()
        }
    }

    private companion object {
        const val MAX_IDS = 1000
    }
}
