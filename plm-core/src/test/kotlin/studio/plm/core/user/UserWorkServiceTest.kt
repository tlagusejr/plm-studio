package studio.plm.core.user

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.CoreJpaTest
import studio.plm.core.CoreTestData

@CoreJpaTest
@Import(UserWorkServiceTest.Sources::class)
class UserWorkServiceTest(
    @Autowired private val work: UserWorkService,
    @Autowired private val data: CoreTestData,
    @Autowired private val source: SwitchableSource,
) {
    class SwitchableSource : UserWorkSource {
        var answer: () -> List<UserWorkGroup> = { emptyList() }
        override fun find(userId: String) = answer()
    }

    @TestConfiguration
    class Sources {
        @Bean
        fun switchableSource() = SwitchableSource()
    }

    private val admin = Actor("admin-id", "admin", "관리자", SystemRole.ADMIN)

    @AfterEach
    fun reset() {
        source.answer = { emptyList() }
    }

    private fun group(kind: UserWorkKind, module: String, type: String, total: Long = 1) = UserWorkGroup(kind, module, type, total, emptyList())

    @Test
    fun `0건은 빼고 kind, module, entityType 순으로 모은다`() {
        source.answer = {
            assertThat(TransactionSynchronizationManager.isCurrentTransactionReadOnly()).isTrue()
            assertThat(TransactionSynchronizationManager.getCurrentTransactionIsolationLevel()).isEqualTo(java.sql.Connection.TRANSACTION_REPEATABLE_READ)
            listOf(
                group(UserWorkKind.OWNERSHIP, "PMS", "TICKET"), group(UserWorkKind.OWNERSHIP, "PMS", "PROJECT"),
                group(UserWorkKind.CHECKOUT, "PDM", "DOCUMENT", 0), group(UserWorkKind.OWNERSHIP, "PDM", "PART"),
                group(UserWorkKind.SOLE_MANAGER, "PMS", "PROJECT"),
            )
        }
        assertThat(work.find(admin, data.newActor().userId).groups.map { Triple(it.kind.name, it.module, it.entityType) }).containsExactly(
            Triple("SOLE_MANAGER", "PMS", "PROJECT"), Triple("OWNERSHIP", "PDM", "PART"),
            Triple("OWNERSHIP", "PMS", "PROJECT"), Triple("OWNERSHIP", "PMS", "TICKET"),
        )
    }

    @Test
    fun `한 모듈이라도 실패하면 빠진 결과를 주지 않고 전체가 실패한다`() {
        val user = data.newActor()
        source.answer = { error("조회 실패") }
        assertThatThrownBy { work.find(admin, user.userId) }.hasMessage("조회 실패")
    }
}
