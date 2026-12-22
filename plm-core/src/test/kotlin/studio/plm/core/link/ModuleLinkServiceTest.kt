package studio.plm.core.link

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.jdbc.core.simple.JdbcClient
import studio.plm.core.CoreJpaTest
import studio.plm.core.CoreTestData
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import java.util.UUID

/** 객체 ID별 리비전 목록(마지막이 최신)을 가진 테스트 해석기. */
class InMemoryResolver(override val module: String) : ObjectRefResolver {
    val revisions = mutableMapOf<String, MutableList<String>>()
    val forbidden = mutableSetOf<String>()

    override fun resolve(ref: ExternalArtifactRef, actor: Actor): ObjectRefResolution {
        val known = revisions[ref.entityId] ?: return ObjectRefResolution.NotFound
        if (ref.entityId in forbidden) return ObjectRefResolution.Forbidden
        val revision = if (ref.revisionId == null) known.lastOrNull() else ref.revisionId.takeIf { it in known } ?: return ObjectRefResolution.NotFound
        return ObjectRefResolution.Resolved(ref.copy(revisionId = revision), "문서 ${ref.entityId}")
    }
}

@TestConfiguration
class LinkTestConfiguration {
    @Bean
    fun pmsResolver() = InMemoryResolver("PMS")
}

@CoreJpaTest
@Import(LinkTestConfiguration::class)
class ModuleLinkServiceTest(
    @Autowired private val links: ModuleLinkService,
    @Autowired private val resolver: InMemoryResolver,
    @Autowired private val jdbc: JdbcClient,
    @Autowired private val data: CoreTestData,
) {
    private lateinit var actor: Actor
    private lateinit var source: ExternalArtifactRef
    private lateinit var target: ExternalArtifactRef

    @BeforeEach
    fun setUp() {
        actor = data.newActor()
        source = data.newOwner("PROJECT").also { resolver.revisions[it.entityId] = mutableListOf() }
        target = data.newOwner().also { resolver.revisions[it.entityId] = mutableListOf("r1", "r2") }
        resolver.forbidden.clear()
    }

    @Test
    fun `LATEST는 해석 시점의 최신본을 따라간다`() {
        val link = create(target, PinPolicy.LATEST)
        assertThat(link.target.revisionId).isEqualTo("r2")

        resolver.revisions.getValue(target.entityId) += "r3"

        assertThat(links.resolve(link.id, actor).target.revisionId).isEqualTo("r3")
        assertThat(data.count("core_module_link", "id = ? and target_revision_id is null", link.id)).isEqualTo(1)
    }

    @Test
    fun `PINNED는 저장한 리비전만 허용하고 최신본으로 대체하지 않는다`() {
        val link = create(target.withRevision("r1"), PinPolicy.PINNED)
        resolver.revisions.getValue(target.entityId) += "r3"
        assertThat(links.resolve(link.id, actor).target.revisionId).isEqualTo("r1")

        resolver.revisions.getValue(target.entityId) -= "r1"

        assertThatThrownBy { links.resolve(link.id, actor) }.hasCode(ErrorCode.NOT_FOUND)
        assertThat(links.listFrom("PMS", "PROJECT", listOf(source.entityId), actor)).isEmpty()
    }

    @Test
    fun `고정 정책과 리비전 지정이 어긋나면 거부한다`() {
        assertViolation(ViolationCode.PIN_REVISION_REQUIRED) { create(target, PinPolicy.PINNED) }
        assertViolation(ViolationCode.PIN_REVISION_NOT_ALLOWED) { create(target.withRevision("r1"), PinPolicy.LATEST) }
        assertViolation(ViolationCode.REFERENCE_NOT_FOUND) { create(target.withRevision("nope"), PinPolicy.PINNED) }
    }

    @Test
    fun `DB CHECK 제약도 고정 정책 불일치를 거부한다`() {
        fun insert(policy: String, revision: String?) = jdbc.sql(
            """
            insert into core_module_link (id, source_module, source_type, source_id, relation, target_module, target_type,
              target_id, pin_policy, target_revision_id, version, created_at, updated_at)
            values (?, 'PMS', 'PROJECT', ?, 'REFERS', 'PMS', 'DELIVERABLE', 'x', ?, ?, 0, '2026-12-22 00:00:00', '2026-12-22 00:00:00')
            """,
        ).param(UUID.randomUUID().toString()).param(UUID.randomUUID().toString()).param(policy).param(revision).update()

        assertThat(insert("LATEST", null)).isEqualTo(1)
        assertThat(insert("PINNED", "r1")).isEqualTo(1)
        assertThatThrownBy { insert("LATEST", "r1") }.isInstanceOf(DataIntegrityViolationException::class.java)
        assertThatThrownBy { insert("PINNED", null) }.isInstanceOf(DataIntegrityViolationException::class.java)
        assertThatThrownBy { insert("OTHER", null) }.isInstanceOf(DataIntegrityViolationException::class.java)
    }

    @Test
    fun `미등록 모듈은 새 연결을 막고 기존 링크를 숨긴다`() {
        val part = ExternalArtifactRef("PDM", "PART", "p-1")
        assertViolation(ViolationCode.MODULE_UNAVAILABLE) { create(part, PinPolicy.LATEST) }

        jdbc.sql(
            """
            insert into core_module_link (id, source_module, source_type, source_id, relation, target_module, target_type,
              target_id, pin_policy, version, created_at, updated_at)
            values (?, 'PMS', 'PROJECT', ?, 'REFERS', 'PDM', 'PART', 'p-1', 'LATEST', 0, '2026-12-22 00:00:00', '2026-12-22 00:00:00')
            """,
        ).param(UUID.randomUUID().toString()).param(source.entityId).update()
        val visible = create(target, PinPolicy.LATEST)

        assertThat(links.listFrom("PMS", "PROJECT", listOf(source.entityId), actor).map { it.id }).containsExactly(visible.id)
    }

    @Test
    fun `접근할 수 없는 대상은 연결과 해석이 막히고 목록에서 빠진다`() {
        val link = create(target, PinPolicy.LATEST)
        resolver.forbidden += target.entityId

        assertThatThrownBy { links.resolve(link.id, actor) }.hasCode(ErrorCode.FORBIDDEN)
        assertThat(links.listFrom("PMS", "PROJECT", listOf(source.entityId), actor)).isEmpty()
        assertThatThrownBy { create(target, PinPolicy.LATEST) }.hasCode(ErrorCode.FORBIDDEN)
    }

    private fun create(target: ExternalArtifactRef, policy: PinPolicy) =
        data.inTx { links.create(CreateLinkCommand(source, "REFERS", target, policy, data.newScope(), actor)) }

    private fun assertViolation(code: ViolationCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { e ->
            assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(e.violations.map { it.code }).containsExactly(code)
        }
    }

    private fun org.assertj.core.api.AbstractThrowableAssert<*, *>.hasCode(code: ErrorCode) =
        isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
}
