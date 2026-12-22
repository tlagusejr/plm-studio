package studio.plm.app.web

import jakarta.persistence.LockTimeoutException
import jakarta.persistence.OptimisticLockException
import jakarta.persistence.PessimisticLockException
import org.hibernate.StaleStateException
import org.hibernate.exception.LockAcquisitionException
import org.springframework.dao.DuplicateKeyException
import org.springframework.dao.OptimisticLockingFailureException
import org.springframework.dao.PessimisticLockingFailureException
import studio.plm.core.common.ErrorCode
import java.sql.SQLException

/**
 * DB 예외를 원인 사슬까지 확인해 409로 분류한다. flush·커밋 시점 예외는 다른 예외로 감싸여 올 수 있다.
 *
 * 분류되지 않으면 null이며 호출자가 500으로 처리한다.
 */
object PersistenceExceptionClassifier {
    fun classify(error: Throwable): ErrorCode? {
        val chain = generateSequence(error) { it.cause }.take(MAX_DEPTH).toList()
        return when {
            chain.any(::isLockConflict) -> ErrorCode.LOCK_CONFLICT
            chain.any(::isStale) -> ErrorCode.STALE_VERSION
            chain.any(::isDuplicate) -> ErrorCode.DUPLICATE
            else -> null
        }
    }

    private fun isStale(e: Throwable) = e is OptimisticLockingFailureException || e is OptimisticLockException || e is StaleStateException

    private fun isLockConflict(e: Throwable) = e is PessimisticLockingFailureException || e is PessimisticLockException ||
        e is LockTimeoutException || e is LockAcquisitionException || e is org.hibernate.PessimisticLockException ||
        (e is SQLException && (e.errorCode in LOCK_ERROR_CODES || e.sqlState == "40001"))

    private fun isDuplicate(e: Throwable) = e is DuplicateKeyException ||
        (e is SQLException && (e.errorCode == MYSQL_DUPLICATE_ENTRY || e.errorCode == H2_DUPLICATE_KEY))

    private const val MAX_DEPTH = 20
    private const val MYSQL_DUPLICATE_ENTRY = 1062
    private const val H2_DUPLICATE_KEY = 23505

    /** MySQL 1205 락 대기 초과·1213 데드락, H2 50200 락 대기 초과·40001 데드락. */
    private val LOCK_ERROR_CODES = setOf(1205, 1213, 50200, 40001)
}
