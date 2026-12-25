package studio.plm.core.testkit

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.lang.management.ManagementFactory
import java.lang.reflect.Proxy
import java.sql.Connection
import java.sql.Statement
import javax.sql.DataSource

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
