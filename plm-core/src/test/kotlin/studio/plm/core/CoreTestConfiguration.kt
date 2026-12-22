package studio.plm.core

import org.springframework.boot.SpringBootConfiguration
import org.springframework.boot.autoconfigure.EnableAutoConfiguration
import org.springframework.boot.autoconfigure.domain.EntityScan
import org.springframework.boot.test.autoconfigure.jdbc.AutoConfigureTestDatabase
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest
import org.springframework.boot.test.context.TestComponent
import org.springframework.context.annotation.Import
import org.springframework.data.jpa.repository.config.EnableJpaRepositories
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.ContextConfiguration
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.FileMetaInput
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.testkit.FixedClockConfiguration
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import java.util.UUID

/** plm-core 전용 테스트 부트 구성. 실행 모듈(plm-app)에 의존하지 않는다. */
@SpringBootConfiguration
@EnableAutoConfiguration
@EntityScan("studio.plm.core")
@EnableJpaRepositories("studio.plm.core")
@Import(CoreModuleConfiguration::class)
class CoreTestConfiguration

/**
 * core JPA 슬라이스. 테스트 메서드를 감싸는 트랜잭션을 끄고 각 테스트가 실제로 커밋·롤백하게 한다.
 */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
@ContextConfiguration(classes = [CoreTestConfiguration::class])
@Import(SqlCaptureConfiguration::class, FixedClockConfiguration::class, CoreTestData::class)
@ActiveProfiles("test")
@Transactional(propagation = Propagation.NOT_SUPPORTED)
annotation class CoreJpaTest

@TestComponent
class CoreTestData(
    private val users: UserService,
    private val revisions: RevisionService,
    private val jdbc: JdbcClient,
    transactionManager: PlatformTransactionManager,
) {
    val tx = TransactionTemplate(transactionManager)

    fun <T : Any> inTx(block: () -> T): T = requireNotNull(tx.execute { block() })

    fun newActor(prefix: String = "user"): Actor {
        val login = "$prefix-${UUID.randomUUID().toString().take(8)}"
        users.create(login, "테스트 $prefix")
        return requireNotNull(users.findActiveActor(login))
    }

    fun newScope() = ScopeRef("PMS", UUID.randomUUID().toString())

    fun newOwner(type: String = "DELIVERABLE") = ExternalArtifactRef("PMS", type, UUID.randomUUID().toString())

    fun draft(actor: Actor, scope: ScopeRef, owner: ExternalArtifactRef = newOwner(), file: FileMetaInput? = SAMPLE_FILE): RevisionView =
        inTx { revisions.create(CreateRevisionCommand(owner, scope, "초안", file, actor)) }

    fun released(actor: Actor, scope: ScopeRef, owner: ExternalArtifactRef = newOwner()): RevisionView {
        val draft = draft(actor, scope, owner)
        return inTx {
            revisions.transition(draft.id, LifecycleState.IN_REVIEW, scope, actor)
            revisions.transition(draft.id, LifecycleState.RELEASED, scope, actor)
        }
    }

    fun auditActions(scope: ScopeRef): List<String> =
        jdbc.sql("select action from core_audit_log where scope_id = ? order by occurred_at").param(scope.id).query(String::class.java).list()

    fun count(table: String, where: String = "1=1", vararg params: Any): Long {
        var spec = jdbc.sql("select count(*) from $table where $where")
        params.forEach { spec = spec.param(it) }
        return spec.query(Long::class.java).single()
    }

    companion object {
        val SAMPLE_FILE = FileMetaInput("요구사항서.pdf", 1024, "a".repeat(64))
    }
}
