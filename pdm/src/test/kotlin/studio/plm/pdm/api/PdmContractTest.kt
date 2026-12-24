package studio.plm.pdm.api

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionNumber
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import studio.plm.pdm.api.fake.FakePdmAccess
import studio.plm.pdm.api.fake.FakePdmScope
import studio.plm.pdm.shared.PdmRevisionScheme
import java.math.BigDecimal

/** Spring 없이 확인하는 값 규칙과 대역 계약. */
class PdmContractTest {
    private val fake = FakePdmAccess()
    private val editor = Actor("u-1", "editor", "편집자", SystemRole.USER)
    private val outsider = Actor("u-2", "outsider", "외부인", SystemRole.USER)
    private val scope = fake.put(FakePdmScope(ownerId = "u-0", members = mapOf(editor.userId to PdmRole.EDITOR, "u-9" to PdmRole.APPROVER), version = 3))

    @BeforeEach
    fun begin() {
        TransactionSynchronizationManager.setActualTransactionActive(true)
        TransactionSynchronizationManager.initSynchronization()
    }

    @AfterEach
    fun end() {
        complete(TransactionSynchronization.STATUS_ROLLED_BACK)
        TransactionSynchronizationManager.clear()
    }

    @Test
    fun `개정 번호는 A1에서 시작해 반복과 개정을 구분한다`() {
        val scheme = PdmRevisionScheme()
        assertThat(scheme.next(null, RevisionChange.NEW_REVISION)).isEqualTo(RevisionNumber("A", 1))
        assertThat(scheme.next(RevisionNumber("A", 1), RevisionChange.NEW_ITERATION)).isEqualTo(RevisionNumber("A", 2))
        assertThat(scheme.next(RevisionNumber("A", 7), RevisionChange.NEW_REVISION)).isEqualTo(RevisionNumber("B", 1))
        val labels = mapOf("Z" to "AA", "AZ" to "BA", "ZZ" to "AAA", "AAZ" to "ABA")
        labels.forEach { (from, to) -> assertThat(scheme.next(RevisionNumber(from, 1), RevisionChange.NEW_REVISION).label).isEqualTo(to) }
        assertCode(ErrorCode.INVALID_TRANSITION) { scheme.next(RevisionNumber("v1", 1), RevisionChange.NEW_REVISION) }
    }

    @Test
    fun `수량은 정밀도를 잃지 않는 양의 10진 문자열이다`() {
        assertThat(PdmQuantity.parse("123456789012.123456", "q")).isEqualByComparingTo(BigDecimal("123456789012.123456"))
        assertThat(PdmQuantity.format(BigDecimal("1.500000"))).isEqualTo("1.5")
        assertThat(PdmQuantity.format(BigDecimal("100.000000"))).isEqualTo("100")
        listOf("0", "0.000000", "-1", "1e3", "1.1234567", "1234567890123", "", " 1", "NaN").forEach { raw ->
            assertCode(ErrorCode.INVALID_INPUT) { PdmQuantity.parse(raw, "q") }
        }
    }

    @Test
    fun `번호는 한 가지 방식으로만 정규화한다`() {
        assertThat(PdmNumbers.normalize(" ab-01.x_2 ", "number")).isEqualTo("AB-01.X_2")
        listOf("", "-A", "가", "A B", "A/B", "A".repeat(65)).forEach { raw -> assertCode(ErrorCode.INVALID_INPUT) { PdmNumbers.normalize(raw, "number") } }
    }

    @Test
    fun `대역도 404와 403을 버전 충돌보다 먼저 돌려준다`() {
        assertCode(ErrorCode.NOT_FOUND) { fake.lockForWrite("none", editor, 0) {} }
        assertCode(ErrorCode.FORBIDDEN) { fake.lockForWrite(scope.id, outsider, 0) { error("실행되면 안 된다") } }
        assertCode(ErrorCode.NOT_FOUND) { fake.lockForWrite(scope.id, editor, 0) { throw PlmException.notFound() } }
        assertCode(ErrorCode.STALE_VERSION) { fake.lockForWrite(scope.id, editor, 2) {} }
        assertCode(ErrorCode.INVALID_INPUT) { fake.requireApprovers(scope.id, listOf("u-9", editor.userId)) }
    }

    @Test
    fun `대역은 finishWrite를 한 번만 허용하고 롤백하면 버전을 되돌린다`() {
        assertThatThrownBy { fake.finishWrite(scope.id) }.isInstanceOf(IllegalStateException::class.java)
        fake.lockForWrite(scope.id, editor, 3) {}
        assertThat(fake.finishWrite(scope.id)).isEqualTo(4)
        assertThatThrownBy { fake.finishWrite(scope.id) }.isInstanceOf(IllegalStateException::class.java)
        complete(TransactionSynchronization.STATUS_ROLLED_BACK)
        assertThat(fake.get(scope.id).version).isEqualTo(3)
    }

    @Test
    fun `대역도 finishWrite 없이 커밋하지 못한다`() {
        fake.lockForWrite(scope.id, editor, 3) {}
        assertThatThrownBy { beforeCommit() }.isInstanceOf(IllegalStateException::class.java).hasMessageContaining("finishWrite")
        complete(TransactionSynchronization.STATUS_ROLLED_BACK)
        fake.lockForWrite(scope.id, editor, 3) {}
        fake.finishWrite(scope.id)
        beforeCommit()
        complete(TransactionSynchronization.STATUS_COMMITTED)
        assertThat(fake.get(scope.id).version).isEqualTo(4)
    }

    @Test
    fun `남의 초안은 MANAGER도 고칠 수 없다`() {
        fun locked(role: PdmRole) = LockedPdmScope("s", "u-0", role, 1, PdmOwnerChangeRule.MANAGER_AND_OWNER)
        locked(PdmRole.EDITOR).requireDraftOwner(editor.userId, editor)
        assertCode(ErrorCode.FORBIDDEN) { locked(PdmRole.MANAGER).requireDraftOwner("u-0", editor) }
        listOf(PdmRole.VIEWER, PdmRole.APPROVER).forEach { role -> assertCode(ErrorCode.FORBIDDEN) { locked(role).requireDraftOwner(editor.userId, editor) } }
    }

    @Test
    fun `소유자 변경 규칙은 역할과 소유 여부로 판정한다`() {
        // (규칙, 역할, 대상 소유자인가). 여기에 없는 조합은 모두 403이다.
        val allowed = setOf(
            Triple(PdmOwnerChangeRule.MANAGER_AND_OWNER, PdmRole.MANAGER, true),
            Triple(PdmOwnerChangeRule.MANAGER_AND_OWNER, PdmRole.MANAGER, false),
            Triple(PdmOwnerChangeRule.MANAGER_AND_OWNER, PdmRole.EDITOR, true),
            Triple(PdmOwnerChangeRule.MANAGER_ONLY, PdmRole.MANAGER, true),
            Triple(PdmOwnerChangeRule.MANAGER_ONLY, PdmRole.MANAGER, false),
        )
        PdmOwnerChangeRule.entries.forEach { rule ->
            PdmRole.entries.forEach { role ->
                listOf(true, false).forEach { owns ->
                    val locked = LockedPdmScope("s", "u-0", role, 1, rule)
                    val attempt = { locked.requireOwnerChange(if (owns) editor.userId else "u-0", editor) }
                    if (Triple(rule, role, owns) in allowed) attempt() else assertCode(ErrorCode.FORBIDDEN, attempt)
                }
            }
        }
    }

    private fun beforeCommit() = TransactionSynchronizationManager.getSynchronizations().forEach { it.beforeCommit(false) }

    private fun complete(status: Int) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) return
        TransactionSynchronizationManager.getSynchronizations().forEach { it.afterCompletion(status) }
        TransactionSynchronizationManager.clearSynchronization()
        TransactionSynchronizationManager.initSynchronization()
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }
}
