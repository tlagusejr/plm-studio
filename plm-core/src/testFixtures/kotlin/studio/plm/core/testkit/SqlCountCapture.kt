package studio.plm.core.testkit

import java.lang.reflect.InvocationHandler
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.lang.reflect.Proxy
import java.sql.CallableStatement
import java.sql.Connection
import java.sql.PreparedStatement
import java.sql.Statement
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicLong
import javax.sql.DataSource

enum class SqlEventType { TX_BEGIN, SQL, COMMIT, ROLLBACK }

/** 실행 순서대로 기록한 JDBC 사건 한 건. [connectionId]는 논리 연결(getConnection 한 번)마다 새로 매긴다. */
data class SqlEvent(
    val sequence: Long,
    val connectionId: Long,
    val threadName: String,
    val type: SqlEventType,
    val sql: String? = null,
) {
    val isSelect: Boolean get() = startsWith("select")
    val isInsert: Boolean get() = startsWith("insert")
    val isUpdate: Boolean get() = startsWith("update")
    val isDelete: Boolean get() = startsWith("delete")
    val isForUpdate: Boolean get() = isSelect && Regex("\\bfor\\s+update\\b", RegexOption.IGNORE_CASE).containsMatchIn(sql!!)

    fun touches(table: String): Boolean = sql != null && Regex("\\b${Regex.escape(table)}\\b", RegexOption.IGNORE_CASE).containsMatchIn(sql)

    private fun startsWith(keyword: String) = sql?.trimStart()?.startsWith(keyword, ignoreCase = true) == true
}

/** 한 구간에서 실행된 SQL 기록. */
class SqlCaptureResult(val events: List<SqlEvent>) {
    val statements: List<SqlEvent> = events.filter { it.type == SqlEventType.SQL }
    val selectCount: Int get() = statements.count { it.isSelect }
    val insertCount: Int get() = statements.count { it.isInsert }
    val updateCount: Int get() = statements.count { it.isUpdate }
    val deleteCount: Int get() = statements.count { it.isDelete }

    fun onThread(threadName: String) = SqlCaptureResult(events.filter { it.threadName == threadName })

    /** 트랜잭션별 SQL 목록. TX 밖(autocommit) SQL은 포함하지 않는다. */
    fun transactions(): List<List<SqlEvent>> {
        val open = linkedMapOf<Long, MutableList<SqlEvent>>()
        val all = mutableListOf<MutableList<SqlEvent>>()
        events.forEach { event ->
            when (event.type) {
                SqlEventType.TX_BEGIN -> open[event.connectionId] = mutableListOf<SqlEvent>().also { all += it }
                SqlEventType.SQL -> open[event.connectionId]?.add(event)
                SqlEventType.COMMIT, SqlEventType.ROLLBACK -> open.remove(event.connectionId)
            }
        }
        return all.filter { it.isNotEmpty() }
    }

    /** 각 트랜잭션의 첫 업무 SQL. PMS 쓰기는 pms_project FOR UPDATE여야 한다. */
    fun firstStatementPerTransaction(): List<SqlEvent> = transactions().map { it.first() }

    override fun toString(): String = events.joinToString("\n") { "#${it.sequence} c${it.connectionId} [${it.threadName}] ${it.type} ${it.sql ?: ""}" }
}

/**
 * 순수 JDK 동적 프록시로 JDBC 실행을 기록하는 테스트 도구. 외부 라이브러리를 쓰지 않는다.
 *
 * prepare가 아니라 execute 시점에 기록하므로 준비만 하고 실행하지 않은 SQL은 세지 않는다. batch 한 번은 한 건이다.
 */
class SqlCountCapture {
    private val sequence = AtomicLong()
    private val connectionIds = AtomicLong()

    // 테스트 메서드 경계에서 clear()로 비우지만, 한 테스트 안에서도 복사 비용 없이 기록하도록 큐를 쓴다.
    private val log = ConcurrentLinkedQueue<SqlEvent>()

    fun wrap(target: DataSource): DataSource = proxy(DataSource::class.java) { method, args ->
        val result = method.call(target, args)
        if (method.name == "getConnection") wrapConnection(result as Connection) else result
    }

    /** [block]이 도는 동안 모든 스레드에서 실행된 SQL을 돌려준다. 블록이 예외를 던지면 그대로 전파한다. */
    fun capture(block: () -> Unit): SqlCaptureResult {
        val from = sequence.get()
        block()
        return since(from)
    }

    fun mark(): Long = sequence.get()

    fun since(mark: Long): SqlCaptureResult = SqlCaptureResult(log.filter { it.sequence > mark }.sortedBy { it.sequence })

    /** 누적된 기록을 비운다. [sequence]는 되돌리지 않아 이후 [mark]·[since]도 단조 증가 순서를 유지한다. */
    fun clear() = log.clear()

    private fun record(connectionId: Long, type: SqlEventType, sql: String? = null) {
        log += SqlEvent(sequence.incrementAndGet(), connectionId, Thread.currentThread().name, type, sql)
    }

    private fun wrapConnection(target: Connection): Connection {
        val id = connectionIds.incrementAndGet()
        return proxy(Connection::class.java) { method, args ->
            when (method.name) {
                "setAutoCommit" -> if (args[0] == false && target.autoCommit) record(id, SqlEventType.TX_BEGIN)
                "commit" -> record(id, SqlEventType.COMMIT)
                "rollback" -> record(id, SqlEventType.ROLLBACK)
            }
            when (val result = method.call(target, args)) {
                is CallableStatement -> wrapStatement(CallableStatement::class.java, result, id, args.firstOrNull() as? String)
                is PreparedStatement -> wrapStatement(PreparedStatement::class.java, result, id, args.firstOrNull() as? String)
                is Statement -> wrapStatement(Statement::class.java, result, id, null)
                else -> result
            }
        }
    }

    private fun <T : Statement> wrapStatement(type: Class<T>, target: Statement, connectionId: Long, prepared: String?): T {
        var batchSql: String? = null
        return proxy(type) { method, args ->
            when {
                method.name == "addBatch" && args.isNotEmpty() -> batchSql = args[0] as String
                method.name.startsWith("execute") ->
                    record(connectionId, SqlEventType.SQL, args.firstOrNull() as? String ?: prepared ?: batchSql ?: "<unknown>")
            }
            method.call(target, args)
        }
    }

    private fun Method.call(target: Any, args: Array<out Any?>): Any? = try {
        invoke(target, *args)
    } catch (e: InvocationTargetException) {
        throw e.targetException
    }

    private fun <T> proxy(type: Class<T>, handler: (Method, Array<out Any?>) -> Any?): T = type.cast(
        Proxy.newProxyInstance(
            SqlCountCapture::class.java.classLoader,
            arrayOf<Class<*>>(type),
            InvocationHandler { _, method, args -> handler(method, args ?: emptyArray()) },
        ),
    )
}
