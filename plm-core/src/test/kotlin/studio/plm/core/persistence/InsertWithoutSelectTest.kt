package studio.plm.core.persistence

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import studio.plm.core.CoreJpaTest
import studio.plm.core.CoreTestData
import studio.plm.core.audit.CoreAuditLog
import studio.plm.core.audit.CoreAuditLogRepository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.gate.CoreBaseline
import studio.plm.core.gate.CoreBaselineItem
import studio.plm.core.gate.CoreBaselineItemId
import studio.plm.core.gate.CoreBaselineItemRepository
import studio.plm.core.gate.CoreBaselineRepository
import studio.plm.core.testkit.SqlCaptureResult
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.user.CoreUser
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import java.time.Instant
import java.util.UUID

/** 신규 엔티티 saveAndFlush 구간에서 SELECT 0건 · INSERT 1건. 준비 데이터 생성은 측정 구간 밖이다. */
@CoreJpaTest
class InsertWithoutSelectTest(
    @Autowired private val data: CoreTestData,
    @Autowired private val capture: SqlCountCapture,
    @Autowired private val users: CoreUserRepository,
    @Autowired private val audits: CoreAuditLogRepository,
    @Autowired private val baselines: CoreBaselineRepository,
    @Autowired private val items: CoreBaselineItemRepository,
) {
    private val now: Instant = Instant.parse("2026-12-22T00:00:00Z")

    @Test
    fun `가변 UUID 엔티티는 SELECT 없이 INSERT 1건이다`() {
        val user = CoreUser("Insert-${UUID.randomUUID().toString().take(8)}", "이름", SystemRole.USER)
        assertThat(user.version).isNull()

        val sql = capture.capture { users.saveAndFlush(user) }

        assertSingleInsert(sql, "core_user")
        assertThat(user.version).isNotNull()
        assertThat(data.count("core_user", "id = ? and version is not null", user.id)).isEqualTo(1)
    }

    @Test
    fun `불변 UUID 엔티티는 SELECT 없이 INSERT 1건이다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val log = CoreAuditLog(actor.userId, scope, data.newOwner(), "TEST", null, "X", null, now)
        val baseline = CoreBaseline(scope, "L-1", actor.userId, now)
        assertThat(log.isNew).isTrue()
        assertThat(baseline.isNew).isTrue()

        assertSingleInsert(capture.capture { audits.saveAndFlush(log) }, "core_audit_log")
        assertSingleInsert(capture.capture { baselines.saveAndFlush(baseline) }, "core_baseline")

        assertThat(log.isNew).isFalse()
        assertThat(baseline.isNew).isFalse()
        assertThat(baselines.findById(baseline.id)!!.isNew).isFalse()
    }

    @Test
    fun `불변 복합 PK 엔티티는 SELECT 없이 INSERT 1건이다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val revision = data.released(actor, scope)
        val baseline = baselines.saveAndFlush(CoreBaseline(scope, "L-1", actor.userId, now))
        val item = CoreBaselineItem(itemId(baseline.id, revision.ownerRef), revision.id)
        assertThat(item.isNew).isTrue()

        assertSingleInsert(capture.capture { items.saveAndFlush(item) }, "core_baseline_item")

        assertThat(item.isNew).isFalse()
        assertThat(items.findAllByIdBaselineId(baseline.id).single().isNew).isFalse()
    }

    @Test
    fun `DB가 Baseline 항목의 객체와 리비전 소유자 불일치를 거부한다`() {
        val actor = data.newActor()
        val scope = data.newScope()
        val revision = data.released(actor, scope)
        val baseline = baselines.saveAndFlush(CoreBaseline(scope, "L-1", actor.userId, now))

        assertThatThrownBy { items.saveAndFlush(CoreBaselineItem(itemId(baseline.id, data.newOwner()), revision.id)) }
            .isInstanceOf(org.springframework.dao.DataIntegrityViolationException::class.java)
    }

    private fun itemId(baselineId: String, ref: ExternalArtifactRef) = CoreBaselineItemId(baselineId, ref.module, ref.entityType, ref.entityId)

    private fun assertSingleInsert(sql: SqlCaptureResult, table: String) {
        assertThat(sql.selectCount).describedAs("SELECT\n$sql").isZero()
        assertThat(sql.insertCount).describedAs("INSERT\n$sql").isEqualTo(1)
        assertThat(sql.statements).hasSize(1)
        assertThat(sql.statements.single().touches(table)).isTrue()
    }
}
