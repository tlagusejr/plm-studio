package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import org.springframework.beans.factory.annotation.Autowired
import studio.plm.it.admin.PasswordAuditCases
import javax.sql.DataSource

@Tag("mysql")
@MysqlPdmIntegrationTest
class MysqlPasswordAuditTest(@Autowired private val dataSource: DataSource) : PasswordAuditCases() {
    @BeforeEach
    fun checkDatabase() {
        dataSource.connection.use {
            assertThat(it.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(it.catalog).isEqualTo("plm_test")
        }
    }
}
