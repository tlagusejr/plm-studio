package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import studio.plm.core.testkit.SqlCountCapture
import java.sql.Connection
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

/**
 * 실제 MySQL 8.0 동시성 테스트에서 잠금 대기 상태를 확인하는 공통 도우미.
 * 300ms 대기는 잠금에서 실제로 멈춰 있는지 확인하기 위한 최소 구간이므로 줄이지 않는다.
 */
object MysqlLockWait {
    private const val POLL_INTERVAL_MS = 20L
    private const val BLOCKED_CONFIRM_WAIT_MS = 300L
    private const val DEFAULT_REACH_TIMEOUT_SECONDS = 4L
    private val ALLOWED_LOCK_TABLES = setOf("pdm_part", "pdm_ecr")

    /** [reached]의 SQL이 실행을 시작한 뒤에도 [pending]이 끝나지 않고 기다리는지 확인한다. */
    fun awaitBlocked(
        pending: Future<*>,
        notReachedMessage: String = "요청이 기대한 SQL에 도달하지 않았습니다.",
        waitingDescription: String = "잠금에서 기다리는 중",
        reachTimeoutSeconds: Long = DEFAULT_REACH_TIMEOUT_SECONDS,
        reached: () -> Boolean,
    ) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(reachTimeoutSeconds)
        while (!reached()) {
            check(System.nanoTime() < deadline && !pending.isDone) { notReachedMessage }
            Thread.sleep(POLL_INTERVAL_MS)
        }
        Thread.sleep(BLOCKED_CONFIRM_WAIT_MS)
        assertThat(pending.isDone).describedAs(waitingDescription).isFalse()
    }

    /** 다른 연결이 커밋되지 않은 트랜잭션을 유지한 채 [block]을 실행하고 끝나면 되돌린다. */
    fun <T> holdingConnection(dataSource: DataSource, block: (Connection) -> T): T = dataSource.connection.use { holder ->
        holder.autoCommit = false
        try {
            block(holder)
        } finally {
            holder.rollback()
        }
    }

    /**
     * [table] 행을 다른 연결이 잠근 동안 [first]가 범위 잠금을 쥔 채 [table] 잠금에서 멈추고,
     * [second]가 `pdm_scope` 잠금에서 기다리게 한 뒤 잠금을 풀어 항상 [first]가 먼저 커밋하도록 실행한다.
     */
    fun <T> runInLockOrder(
        dataSource: DataSource,
        sql: SqlCountCapture,
        table: String,
        rowId: String,
        first: () -> T,
        second: () -> T,
    ): Pair<T, T> {
        require(table in ALLOWED_LOCK_TABLES) { "허용되지 않은 잠금 대상 테이블입니다: $table" }
        val executor = Executors.newFixedThreadPool(2)
        try {
            return holdingConnection(dataSource) { holder ->
                holder.prepareStatement("select id from $table where id = ? for update").use {
                    it.setString(1, rowId)
                    it.executeQuery().use { rows -> check(rows.next()) { "$table 행이 없습니다: $rowId" } }
                }
                val mark = sql.mark()
                fun lockQueries(targetTable: String) = sql.since(mark).statements.count { it.isForUpdate && it.touches(targetTable) }
                val leading = executor.submit(Callable { first() })
                awaitBlocked(leading) { lockQueries(table) == 1 }
                val trailing = executor.submit(Callable { second() })
                awaitBlocked(trailing) { lockQueries("pdm_scope") == 2 }
                assertThat(leading.isDone).isFalse()
                holder.rollback()
                leading.get(20, TimeUnit.SECONDS) to trailing.get(20, TimeUnit.SECONDS)
            }
        } finally {
            executor.shutdownNow()
        }
    }
}
