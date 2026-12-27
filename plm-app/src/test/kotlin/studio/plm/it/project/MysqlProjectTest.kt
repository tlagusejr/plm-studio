package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.ConfigurableTransactionManager
import org.springframework.transaction.TransactionExecution
import org.springframework.transaction.TransactionExecutionListener
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import javax.sql.DataSource

@Tag("mysql")
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@AutoConfigureMockMvc
@ActiveProfiles("test", "mysql")
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class MysqlProjectTest : ProjectFixture() {
    @Autowired lateinit var dataSource: DataSource
    @Autowired lateinit var manager: ConfigurableTransactionManager

    private fun verifyDatabase() = dataSource.connection.use {
        assertThat(it.metaData.databaseProductName).isEqualTo("MySQL")
        assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
        assertThat(it.catalog).isEqualTo("plm_test")
        assertThat(it.transactionIsolation).isEqualTo(java.sql.Connection.TRANSACTION_REPEATABLE_READ)
    }

    @Test fun mysqlMoveGateThenShrink() {
        verifyDatabase()
        moveGateThenShrink()
    }

    @Test fun mysqlGatePassRace() {
        verifyDatabase()
        doubleApproval()
        newProject()
        val before = get(path)
        val history = get("$path/audit")
        var writerId: Long? = null
        var timeout: Int? = null
        // Inspect B's bound connection after its failed lock, before Spring rolls it back.
        val listener = object : TransactionExecutionListener {
            override fun beforeRollback(transaction: TransactionExecution) {
                if (!transaction.isReadOnly && transaction.isNewTransaction) {
                    jdbc.queryForObject("select connection_id(), @@SESSION.innodb_lock_wait_timeout") { rs, _ ->
                        writerId = rs.getLong(1)
                        timeout = rs.getInt(2)
                        true
                    }
                }
            }
        }
        val previous = manager.transactionExecutionListeners.toList()
        manager.setTransactionExecutionListeners(previous + listener)
        try {
            dataSource.connection.use { holder ->
                holder.autoCommit = false
                try {
                    val holderId = holder.prepareStatement("select connection_id() from pms_project where id=? for update").use {
                        it.setString(1, id)
                        it.executeQuery().use { rows -> check(rows.next()); rows.getLong(1) }
                    }
                    val error = call("PATCH", path, body = mapOf("name" to "대기 중")).expect(409)
                    assertThat(error["code"].asText()).isEqualTo("LOCK_CONFLICT")
                    assertThat(timeout).isEqualTo(5)
                    assertThat(writerId).isNotNull().isNotEqualTo(holderId)
                } finally {
                    holder.rollback()
                }
            }
        } finally {
            manager.setTransactionExecutionListeners(previous)
        }
        assertThat(get(path)).isEqualTo(before)
        assertThat(get("$path/audit")).isEqualTo(history)
    }

    @Test fun mysqlInboxFinalApprovalVsBlockingTicket() {
        verifyDatabase()
        inboxVsTicket()
    }

    @Test fun mysqlReleaseOwnerOfPassedGate() {
        verifyDatabase()
        releaseOwnerOfPassedGate()
    }
}
