package studio.plm.it.core

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import studio.plm.pms.api.LockedProjectScope
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.ProjectRole
import studio.plm.pms.api.fake.FakeProject
import studio.plm.pms.api.fake.FakeProjectAccess

/** lockForWriteAuthorized의 확인 순서: 존재 404 → 멤버 403 → authorize 404·403 → 버전 409. */
class FakeProjectAccessTest {
    private val fake = FakeProjectAccess()
    private val member = Actor("u-1", "member", "멤버", SystemRole.USER)
    private val outsider = Actor("u-2", "outsider", "비멤버", SystemRole.USER)
    private val project = fake.put(FakeProject(ownerId = "u-0", members = mapOf(member.userId to ProjectRole.MEMBER), version = 3))
    private val authorized = mutableListOf<LockedProjectScope>()

    @BeforeEach
    fun begin() = TransactionSynchronizationManager.setActualTransactionActive(true)

    @AfterEach
    fun end() = TransactionSynchronizationManager.setActualTransactionActive(false)

    @Test
    fun `버전이 어긋나도 authorize의 404와 403이 먼저다`() {
        assertCode(ErrorCode.NOT_FOUND) { lock(version = 2) { throw PlmException.notFound() } }
        assertCode(ErrorCode.FORBIDDEN) { lock(version = 2) { throw PlmException.forbidden() } }
    }

    @Test
    fun `authorize를 통과한 뒤에 버전을 비교한다`() {
        assertCode(ErrorCode.STALE_VERSION) { lock(version = 2) { authorized += it } }
        assertThat(authorized).hasSize(1)

        val scope = lock(version = 3) { authorized += it }
        assertThat(authorized).hasSize(2).last().isEqualTo(scope)
        assertThat(scope.role).isEqualTo(ProjectRole.MEMBER)
    }

    @Test
    fun `프로젝트 부재와 비멤버는 authorize를 실행하기 전에 거부한다`() {
        assertCode(ErrorCode.NOT_FOUND) { fake.lockForWriteAuthorized("none", member, 2) { authorized += it } }
        assertCode(ErrorCode.FORBIDDEN) { lock(actor = outsider, version = 2) { authorized += it } }
        assertThat(authorized).isEmpty()
    }

    @Test
    fun `재정의하지 않은 구현도 authorize 검사를 건너뛰지 않는다`() {
        val legacy = object : ProjectAccess by fake {
            override fun lockForWriteAuthorized(
                projectId: String,
                actor: Actor,
                expectedVersion: Long,
                authorize: (LockedProjectScope) -> Unit,
            ) = super.lockForWriteAuthorized(projectId, actor, expectedVersion, authorize)
        }
        assertCode(ErrorCode.FORBIDDEN) { legacy.lockForWriteAuthorized(project.id, member, 3) { throw PlmException.forbidden() } }
    }

    private fun lock(actor: Actor = member, version: Long, authorize: (LockedProjectScope) -> Unit) =
        fake.lockForWriteAuthorized(project.id, actor, version, authorize)

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }
}
