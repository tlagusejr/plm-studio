package studio.plm.core.event

import org.springframework.context.ApplicationEventPublisher
import org.springframework.stereotype.Component
import org.springframework.transaction.support.TransactionSynchronizationManager

/** 커밋과 함께 확정돼야 하는 작업을 트랜잭션 밖에서 호출하면 즉시 실패시킨다. */
object TransactionGuard {
    fun requireActive(operation: String) {
        check(TransactionSynchronizationManager.isActualTransactionActive()) {
            "$operation 은(는) 활성 트랜잭션 안에서만 호출할 수 있습니다."
        }
    }

    fun requireInactive(operation: String) {
        check(!TransactionSynchronizationManager.isActualTransactionActive()) {
            "$operation 은(는) 트랜잭션 밖에서 호출해야 합니다."
        }
    }
}

/**
 * AFTER_COMMIT 구독자를 위한 도메인 이벤트 발행기.
 *
 * 트랜잭션이 없으면 `@TransactionalEventListener`가 이벤트를 조용히 버리므로 발행 자체를 거부한다.
 */
@Component
class DomainEventPublisher(private val delegate: ApplicationEventPublisher) {
    fun publish(event: Any) {
        TransactionGuard.requireActive("${event.javaClass.simpleName} 발행")
        delegate.publishEvent(event)
    }
}
