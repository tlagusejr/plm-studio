package studio.plm.core.testkit

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.lang.management.ManagementFactory
import java.lang.reflect.Proxy
import java.sql.Connection
import java.sql.Statement
import javax.sql.DataSource
import kotlin.concurrent.thread

/** 기록 도구가 자기를 끼운 테스트의 메모리 측정값을 바꾸지 않는지 확인한다. */
class SqlCountCaptureTest {
    @Test
    fun `SQL 한 건을 기록하는 비용은 앞서 쌓인 기록 수에 따라 늘지 않는다`() {
        val capture = SqlCountCapture()
        val statement = capture.wrap(emptyDataSource()).connection.createStatement()
        repeat(20_000) { statement.execute("select 1") }

        val mark = capture.mark()
        val used = allocatedBytes { repeat(100) { statement.execute("select 2") } }

        // 기록할 때마다 앞의 2만 건을 복사하면 8MB쯤이다.
        assertThat(used).isLessThan(1024L * 1024)
        assertThat(capture.since(mark).statements.map { it.sql }).hasSize(100).containsOnly("select 2")
    }

    @Test
    fun `여러 스레드가 함께 기록해도 빠짐없이 순서대로 돌려주고 지운 뒤에는 새 기록만 남는다`() {
        val capture = SqlCountCapture()
        val source = capture.wrap(emptyDataSource())
        source.connection.createStatement().execute("select 0")

        val result = capture.capture {
            (1..8).map { n -> thread { source.connection.createStatement().let { s -> repeat(500) { i -> s.execute("select $n-$i") } } } }
                .forEach { it.join() }
        }

        assertThat(result.events.map { it.sequence }).isEqualTo((2L..4001L).toList())
        result.statements.groupBy { it.connectionId }.values.also { assertThat(it).hasSize(8) }.forEach { own ->
            val n = own.first().sql!!.substringBefore('-')
            assertThat(own.map { it.sql }).isEqualTo((0 until 500).map { "$n-$it" })
        }

        capture.clear()
        source.connection.createStatement().execute("select 1")
        assertThat(capture.since(0).statements.map { it.sql }).containsExactly("select 1")
    }

    /** 아무것도 실행하지 않는 JDBC 대역. */
    private fun emptyDataSource(): DataSource {
        val statement = fake(Statement::class.java) { false }
        val connection = fake(Connection::class.java) { statement }
        return fake(DataSource::class.java) { connection }
    }

    private fun <T> fake(type: Class<T>, answer: () -> Any): T =
        type.cast(Proxy.newProxyInstance(javaClass.classLoader, arrayOf<Class<*>>(type)) { _, _, _ -> answer() })

    private fun allocatedBytes(block: () -> Unit): Long {
        val threads = ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
        val id = Thread.currentThread().threadId()
        val before = threads.getThreadAllocatedBytes(id)
        block()
        return threads.getThreadAllocatedBytes(id) - before
    }
}
