package studio.plm.core.event

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.transaction.support.TransactionSynchronizationManager
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.gate.GatePassResult
import studio.plm.core.gate.GatePassedEvent
import studio.plm.core.gate.GatePassedEventPublisher
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionStateChangedEvent
import java.time.Clock
import java.time.Instant

class DomainEventPublisherTest {
    private val published = mutableListOf<Any>()
    private val publisher = DomainEventPublisher { published += it }
    private val ref = ExternalArtifactRef("PMS", "DELIVERABLE", "d-1", "r-1")

    @Test
    fun `트랜잭션이 없으면 RevisionStateChangedEvent 발행을 거부한다`() {
        val event = RevisionStateChangedEvent(
            "e-1", ref, ScopeRef("PMS", "p-1"), "r-1", "v1", 1, LifecycleState.RELEASED, null, "u-1", Instant.EPOCH,
        )
        assertThatThrownBy { publisher.publish(event) }.isInstanceOf(IllegalStateException::class.java)
        assertThat(published).isEmpty()
    }

    @Test
    fun `트랜잭션이 없으면 GatePassedEvent 발행을 거부하고 있으면 발행한다`() {
        val gate = GatePassedEventPublisher(publisher, Clock.systemUTC())
        val result = GatePassResult("b-1", listOf(ref))
        assertThatThrownBy { gate.publish("p-1", "g-1", result, "u-1") }.isInstanceOf(IllegalStateException::class.java)
        assertThat(published).isEmpty()

        TransactionSynchronizationManager.setActualTransactionActive(true)
        try {
            gate.publish("p-1", "g-1", result, "u-1")
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(false)
        }
        assertThat(published.single()).isInstanceOfSatisfying(GatePassedEvent::class.java) {
            assertThat(it.baselineId).isEqualTo("b-1")
            assertThat(it.revisionRefs).containsExactly(ref)
        }
    }
}
