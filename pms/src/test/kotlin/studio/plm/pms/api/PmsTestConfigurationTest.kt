package studio.plm.pms.api

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.jdbc.AutoConfigureTestDatabase
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.ContextConfiguration
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.approval.ApprovalDecisionHandler
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.revision.LifecycleState
import studio.plm.core.user.UserService
import studio.plm.pms.PmsTestConfiguration
import studio.plm.pms.api.fake.EnablePmsPortFakes
import studio.plm.pms.api.fake.FakeApprovalDecisionHandler
import studio.plm.pms.api.fake.FakeGateAccess
import studio.plm.pms.api.fake.FakeProject
import studio.plm.pms.api.fake.FakeProjectAccess
import studio.plm.pms.api.fake.FakeQualityRead

/** W2·W3가 쓸 슬라이스 구성과 fake 교체 규칙을 고정한다. */
@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
@ContextConfiguration(classes = [PmsTestConfiguration::class])
@ActiveProfiles("test")
@EnablePmsPortFakes
@Import(PmsTestConfigurationTest.RealGateAccess::class)
@Transactional(propagation = Propagation.NOT_SUPPORTED)
class PmsTestConfigurationTest(
    @Autowired private val projects: ProjectAccess,
    @Autowired private val gates: GateAccess,
    @Autowired private val quality: QualityRead,
    @Autowired private val decisions: ApprovalDecisionHandler,
    @Autowired private val engine: ApprovalEngine,
    @Autowired private val users: UserService,
    @Autowired transactionManager: PlatformTransactionManager,
) {
    /** fake보다 늦게 처리될 수 있는 @Bean 방식의 '실제' 빈. */
    @TestConfiguration
    class RealGateAccess {
        @Bean
        fun realGateAccess(): GateAccess = object : GateAccess {
            override fun requireGate(projectId: String, gateId: String): GateView = throw PlmException.notFound()
        }
    }

    private val tx = TransactionTemplate(transactionManager)

    @Test
    fun `core 서비스가 뜨고 실제 빈이 있는 포트만 fake가 빠진다`() {
        assertThat(engine).isNotNull()
        assertThat(projects).isInstanceOf(FakeProjectAccess::class.java)
        assertThat(quality).isInstanceOf(FakeQualityRead::class.java)
        assertThat(decisions).isInstanceOf(FakeApprovalDecisionHandler::class.java)
        assertThat(gates).isNotInstanceOf(FakeGateAccess::class.java)
    }

    @Test
    fun `fake도 권한·버전 계약을 지키고 롤백 시 버전을 되돌린다`() {
        users.create("fake-pm", "PM")
        users.create("fake-out", "외부인")
        val pm = users.findActiveActor("fake-pm")!!
        val outsider = users.findActiveActor("fake-out")!!
        val fake = projects as FakeProjectAccess
        val project = fake.put(FakeProject(ownerId = pm.userId, members = mapOf(pm.userId to ProjectRole.PM), version = 3))

        assertCode(ErrorCode.FORBIDDEN) { projects.requireRead(project.id, outsider) }
        assertThat(projects.findReadable(setOf(project.id, "none"), outsider)).isEmpty()
        assertCode(ErrorCode.STALE_VERSION) { tx.execute { projects.lockForWrite(project.id, pm, 2) } }
        assertThatThrownBy { projects.lockForWrite(project.id, pm, 3) }.isInstanceOf(IllegalStateException::class.java)

        assertThatThrownBy {
            tx.execute {
                projects.lockForWrite(project.id, pm, 3)
                projects.finishWrite(project.id)
                error("롤백")
            }
        }.hasMessage("롤백")
        assertThat(projects.requireRead(project.id, pm).version).isEqualTo(3)
        assertThat(tx.execute { projects.finishWrite(project.id) }).isEqualTo(4)
    }

    @Test
    fun `core 수명주기를 기존 PMS 상태로 매핑한다`() {
        assertThat(LifecycleState.entries.filter { it != LifecycleState.OBSOLETE }.map { DeliverableStatus.from(it) })
            .containsExactly(DeliverableStatus.DRAFT, DeliverableStatus.IN_REVIEW, DeliverableStatus.APPROVED, DeliverableStatus.REJECTED)
        assertThatThrownBy { DeliverableStatus.from(LifecycleState.OBSOLETE) }.isInstanceOf(IllegalStateException::class.java)
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }
}
