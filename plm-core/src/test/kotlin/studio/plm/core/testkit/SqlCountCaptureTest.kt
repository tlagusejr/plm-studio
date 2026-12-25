package studio.plm.core.testkit

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Bean
import org.springframework.test.context.TestContextManager
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig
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

    @Test
    fun `clear 이후에도 mark와 since와 capture가 단조 순서대로 동작한다`() {
        val capture = SqlCountCapture()
        val statement = capture.wrap(emptyDataSource()).connection.createStatement()
        statement.execute("select before-1")
        statement.execute("select before-2")
        val beforeMark = capture.mark()

        capture.clear()
        assertThat(capture.since(0).events).isEmpty()
        assertThat(capture.mark()).isEqualTo(beforeMark)

        statement.execute("select after-1")
        val afterClearMark = capture.mark()
        assertThat(afterClearMark).isGreaterThan(beforeMark)

        statement.execute("select after-2")
        statement.execute("select after-3")
        val sinceMark = capture.since(afterClearMark)
        assertThat(sinceMark.statements.map { it.sql }).containsExactly("select after-2", "select after-3")
        assertThat(sinceMark.events.map { it.sequence }).containsExactly(afterClearMark + 1, afterClearMark + 2)

        val captured = capture.capture { statement.execute("select after-4") }
        assertThat(captured.statements.map { it.sql }).containsExactly("select after-4")
        assertThat(capture.since(0).statements.map { it.sql })
            .containsExactly("select after-1", "select after-2", "select after-3", "select after-4")
    }

    @Test
    fun `SqlCaptureConfiguration은 Spring 테스트 메서드 경계마다 기록을 자동으로 비운다`() {
        val manager = TestContextManager(SpringLifecycleProbe::class.java)
        val probe = SpringLifecycleProbe()
        val method = SpringLifecycleProbe::class.java.getDeclaredMethod("sample")

        manager.beforeTestClass()
        try {
            manager.prepareTestInstance(probe)
            // 컨텍스트 기동 직후 쌓인 기록은 테스트 메서드 시작 전에 비워진다.
            probe.dataSource.connection.createStatement().execute("select startup")
            assertThat(probe.capture.since(0).statements.map { it.sql }).containsExactly("select startup")

            manager.beforeTestMethod(probe, method)
            assertThat(probe.capture.since(0).events).isEmpty()

            probe.dataSource.connection.createStatement().execute("select inside-test")
            assertThat(probe.capture.since(0).statements.map { it.sql }).containsExactly("select inside-test")

            manager.afterTestMethod(probe, method, null)
            assertThat(probe.capture.since(0).events).isEmpty()
        } finally {
            manager.afterTestClass()
        }
    }

    @SpringJUnitConfig(classes = [SqlCaptureConfiguration::class, SpringLifecycleProbe.FakeDataSourceProvider::class])
    private class SpringLifecycleProbe {
        @Autowired lateinit var capture: SqlCountCapture
        @Autowired lateinit var dataSource: DataSource

        fun sample() = Unit

        /** `@Configuration` 없이 직접 등록해 다른 `@ComponentScan` 테스트의 DataSource를 덮어쓰지 않게 한다. */
        class FakeDataSourceProvider {
            @Bean
            fun dataSource(): DataSource = emptyDataSource()
        }
    }

    private companion object {
        /** 아무것도 실행하지 않는 JDBC 대역. */
        fun emptyDataSource(): DataSource {
            val statement = fake(Statement::class.java) { false }
            val connection = fake(Connection::class.java) { statement }
            return fake(DataSource::class.java) { connection }
        }

        fun <T> fake(type: Class<T>, answer: () -> Any): T =
            type.cast(
                Proxy.newProxyInstance(SqlCountCaptureTest::class.java.classLoader, arrayOf<Class<*>>(type)) { proxy, method, args ->
                    when (method.name) {
                        "hashCode" -> System.identityHashCode(proxy)
                        "equals" -> proxy === args?.firstOrNull()
                        "toString" -> "Fake(${type.simpleName})"
                        else -> answer()
                    }
                },
            )
    }

    private fun allocatedBytes(block: () -> Unit): Long {
        val threads = ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
        val id = Thread.currentThread().threadId()
        val before = threads.getThreadAllocatedBytes(id)
        block()
        return threads.getThreadAllocatedBytes(id) - before
    }
}
