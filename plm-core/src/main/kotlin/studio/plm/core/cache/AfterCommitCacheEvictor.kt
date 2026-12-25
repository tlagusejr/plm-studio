package studio.plm.core.cache

import org.slf4j.LoggerFactory
import org.springframework.stereotype.Component
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager

/**
 * 트랜잭션 커밋 직후에만 캐시를 무효화한다.
 *
 * 활성 트랜잭션 안에서는 `TransactionSynchronization.afterCommit()`으로 실행을 미뤄
 * 롤백이나 409 경합 실패 시 캐시가 훼손되지 않게 한다.
 * 트랜잭션이 없을 때만 즉시 무효화한다.
 */
@Component
class AfterCommitCacheEvictor(
    private val cacheProvider: PlmCacheProvider,
) {
    private val log = LoggerFactory.getLogger(javaClass)

    fun evict(cacheName: String, key: String) {
        runAfterCommit("evict($cacheName, $key)") {
            cacheProvider.evict(cacheName, key)
        }
    }

    fun evictAll(cacheName: String) {
        runAfterCommit("evictAll($cacheName)") {
            cacheProvider.evictAll(cacheName)
        }
    }

    fun clearAll() {
        runAfterCommit("clearAll") {
            cacheProvider.clearAll()
        }
    }

    /** 사용자 쓰기(생성·역할·활성 변경) 커밋 직후 관련 3개 캐시 슬롯을 무효화한다. */
    fun evictUser(normalizedLogin: String) {
        runAfterCommit("evictUser($normalizedLogin)") {
            cacheProvider.evict(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, normalizedLogin)
            cacheProvider.evict(PlmCacheNames.USER_VIEW_BY_LOGIN, normalizedLogin)
            // 키 단위 evict로 동일 키 적재 중인 스레드와 직렬화해 stale 목록 재적재를 막는다.
            cacheProvider.evict(PlmCacheNames.USER_LIST_ACTIVE, PlmCacheNames.SINGLETON_KEY)
        }
    }

    private fun runAfterCommit(label: String, action: () -> Unit) {
        if (TransactionSynchronizationManager.isActualTransactionActive() &&
            TransactionSynchronizationManager.isSynchronizationActive()
        ) {
            TransactionSynchronizationManager.registerSynchronization(
                object : TransactionSynchronization {
                    override fun afterCommit() {
                        executeSafely(label, action)
                    }
                },
            )
        } else {
            executeSafely(label, action)
        }
    }

    private fun executeSafely(label: String, action: () -> Unit) {
        try {
            action()
        } catch (ex: Exception) {
            // 커밋이 이미 완료된 뒤의 캐시 무효화 오류가 호출자에게 500으로 전파되지 않게 방어한다.
            log.warn("커밋 후 캐시 무효화 중 오류가 발생했습니다: {}", label, ex)
        }
    }
}
