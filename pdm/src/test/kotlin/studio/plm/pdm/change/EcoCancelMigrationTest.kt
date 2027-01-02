package studio.plm.pdm.change

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.flywaydb.core.Flyway
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.SingleConnectionDataSource
import studio.plm.pdm.shared.EcoCancellations
import studio.plm.pdm.shared.PdmPolicies
import studio.plm.pdm.shared.PdmPolicyProperties
import studio.plm.pdm.shared.PdmScopeRepository
import java.io.File
import java.util.UUID

/** 선택 마이그레이션을 기본 스키마 위에 더했을 때의 제약과, 적용하지 않고 정책만 켠 기동 거부를 H2로 확인한다. MySQL 결과가 아니다. */
class EcoCancelMigrationTest {
    private val source = SingleConnectionDataSource(
        "jdbc:h2:mem:cancel-${UUID.randomUUID()};MODE=MySQL;DATABASE_TO_LOWER=TRUE", "sa", "", true,
    )
    private val jdbc = JdbcTemplate(source)

    @AfterEach
    fun close() = source.destroy()

    private fun migrate(vararg extra: String) {
        Flyway.configure().dataSource(source)
            .locations("classpath:db/migration/core", "classpath:db/migration/pdm", *extra)
            .load().migrate()
    }

    private val optional = "filesystem:" + File(System.getProperty("plm.repo.root"), "docs/pdm/optional/eco-cancel").path

    private fun store(vararg codes: String) =
        EcoCancellations(source, PdmPolicies(PdmPolicyProperties(ecoCancelScopes = codes.toList()), mock(PdmScopeRepository::class.java)))

    private fun eco(id: String, status: String) =
        jdbc.update("insert into pdm_eco values (?, 'scope', ?, '변경', '사유', 'user', ?, null, 0, now(6), now(6))", id, id, status)

    @Test
    fun `기본 스키마는 그대로이고 정책만 켜면 기동하지 않는다`() {
        migrate()
        jdbc.execute("SET REFERENTIAL_INTEGRITY FALSE")
        assertThatThrownBy { eco("cancelled", "CANCELLED") }.isInstanceOf(DataIntegrityViolationException::class.java)
        store().run {
            afterSingletonsInstantiated()
            assertThat(findAll(listOf("any"))).isEmpty()
            assertThat(findAllByEcr(listOf("any"))).isEmpty()
        }
        assertThatThrownBy { store("S-1").afterSingletonsInstantiated() }
            .isInstanceOf(IllegalStateException::class.java).hasMessageContaining("eco-cancel")
    }

    @Test
    fun `기존 행을 지킨 채 CANCELLED와 이력을 더하고 활성 연결의 유일성은 유지한다`() {
        migrate()
        jdbc.execute("SET REFERENTIAL_INTEGRITY FALSE")
        listOf("DRAFT", "IN_REVIEW", "RELEASED").forEach { eco(it.lowercase(), it) }
        jdbc.execute("SET REFERENTIAL_INTEGRITY TRUE")
        migrate(optional)
        jdbc.execute("SET REFERENTIAL_INTEGRITY FALSE")
        store("S-1").afterSingletonsInstantiated()

        eco("cancelled", "CANCELLED")
        assertThatThrownBy { eco("bad", "OTHER") }.isInstanceOf(DataIntegrityViolationException::class.java)
        assertThat(jdbc.queryForList("select status from pdm_eco order by status", String::class.java))
            .containsExactly("CANCELLED", "DRAFT", "IN_REVIEW", "RELEASED")

        fun history(ecoId: String) =
            jdbc.update("insert into pdm_eco_cancellation values (?, 'ecr', '사유', 'user', now(6))", ecoId)
        history("cancelled")
        history("draft")
        assertThatThrownBy { history("cancelled") }.isInstanceOf(DataIntegrityViolationException::class.java)

        fun ecr(id: String) = jdbc.update(
            "insert into pdm_ecr (id, scope_id, number, title, reason, owner_id, status, draft_revision, last_approval_id, eco_id, version, created_at, updated_at) " +
                "values (?, 'scope', ?, '요청', '사유', 'user', 'APPROVED', 1, null, 'draft', 0, now(6), now(6))",
            id, id,
        )
        ecr("first")
        assertThatThrownBy { ecr("second") }.isInstanceOf(DataIntegrityViolationException::class.java)
    }
}
