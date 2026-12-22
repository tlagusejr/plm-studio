package studio.plm.pdm

import org.springframework.boot.SpringBootConfiguration
import org.springframework.boot.autoconfigure.EnableAutoConfiguration
import org.springframework.boot.autoconfigure.domain.EntityScan
import org.springframework.boot.test.autoconfigure.jdbc.AutoConfigureTestDatabase
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest
import org.springframework.boot.test.context.TestComponent
import org.springframework.context.annotation.Import
import org.springframework.data.jpa.repository.config.EnableJpaRepositories
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.ContextConfiguration
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.CoreModuleConfiguration
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.revision.CreateRevisionCommand
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.PdmScopeCreate
import studio.plm.pdm.shared.PdmModuleConfiguration
import studio.plm.pdm.shared.PdmScopeService
import java.util.UUID

/** :pdm 테스트 부트 구성(W1 소유). core와 pdm.shared의 실제 빈만 올리고 기능 서비스는 스캔하지 않는다. */
@SpringBootConfiguration
@EnableAutoConfiguration
@EntityScan("studio.plm.core", "studio.plm.pdm")
@EnableJpaRepositories("studio.plm.core", "studio.plm.pdm")
@Import(CoreModuleConfiguration::class, PdmModuleConfiguration::class)
class PdmTestConfiguration

/**
 * PDM JPA 슬라이스. 각 테스트가 실제로 커밋·롤백한다. 기능 테스트는 대상 서비스를 `@Import`하고 상대 기능은 fake로 채운다.
 *
 * ```
 * @PdmJpaTest
 * @Import(PartService::class)
 * class PartServiceTest(@Autowired private val data: PdmTestData, @Autowired private val parts: PartService)
 * ```
 */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
@ContextConfiguration(classes = [PdmTestConfiguration::class])
@Import(SqlCaptureConfiguration::class, PdmTestData::class)
@ActiveProfiles("test")
@Transactional(propagation = Propagation.NOT_SUPPORTED)
annotation class PdmJpaTest

/** 실제 범위와 멤버를 가진 테스트 데이터. [version]은 마지막 쓰기의 scopeVersion이다. */
class TestScope(val id: String, val manager: Actor, val editor: Actor, val approver: Actor, val approver2: Actor, val viewer: Actor, var version: Long)

@TestComponent
class PdmTestData(
    private val users: UserService,
    private val scopes: PdmScopeService,
    private val revisions: RevisionService,
    transactionManager: PlatformTransactionManager,
) {
    val tx = TransactionTemplate(transactionManager)

    fun <T : Any> inTx(block: () -> T): T = requireNotNull(tx.execute { block() })

    fun actor(prefix: String = "user", role: SystemRole = SystemRole.USER): Actor {
        val login = "$prefix-${UUID.randomUUID().toString().take(8)}"
        users.create(login, "테스트 $prefix", role)
        return requireNotNull(users.findActiveActor(login))
    }

    fun scope(): TestScope {
        val manager = actor("manager")
        val view = scopes.create(manager, PdmScopeCreate("S-${UUID.randomUUID().toString().take(8)}", "테스트 범위"))
        val scope = TestScope(view.id, manager, actor("editor"), actor("approver"), actor("approver2"), actor("viewer"), view.scopeVersion)
        listOf(scope.editor to PdmRole.EDITOR, scope.approver to PdmRole.APPROVER, scope.approver2 to PdmRole.APPROVER, scope.viewer to PdmRole.VIEWER)
            .forEach { (user, role) -> scope.version = scopes.putMember(scope.id, user.userId, role, manager, scope.version).scopeVersion }
        return scope
    }

    /** 상대 기능 없이 core 개정만 만든다. 릴리스 대역과 함께 쓴다. */
    fun revision(scope: TestScope, owner: ExternalArtifactRef, change: RevisionChange = RevisionChange.NEW_REVISION): RevisionView =
        inTx { revisions.create(CreateRevisionCommand(owner, PdmRefs.scope(scope.id), null, null, scope.editor, change)) }

    fun release(scope: TestScope, revisionId: String) = inTx {
        revisions.transition(revisionId, LifecycleState.IN_REVIEW, PdmRefs.scope(scope.id), scope.editor)
        revisions.transition(revisionId, LifecycleState.RELEASED, PdmRefs.scope(scope.id), scope.editor)
    }
}
