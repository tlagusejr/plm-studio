package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.test.context.TestPropertySource
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.vault.SharedVolumeContract
import javax.sql.DataSource

/** 공유 시험은 test 단독이다. CI의 전용 MySQL 스키마와 실제 드라이버를 명시한다. */
@Tag("mysql")
@PdmIntegrationTest
@TestPropertySource(properties = [
    "spring.datasource.url=\${DB_URL}",
    "spring.datasource.username=\${DB_USER}",
    "spring.datasource.password=\${DB_PASSWORD}",
    "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
])
class MysqlSharedVolumeTest : SharedVolumeContract() {
    @Test
    fun mysqlSharedVolumeUsesDedicatedSchema(@Autowired source: DataSource) {
        source.connection.use {
            assertThat(it.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(it.catalog).isEqualTo("plm_test")
        }
    }
}
