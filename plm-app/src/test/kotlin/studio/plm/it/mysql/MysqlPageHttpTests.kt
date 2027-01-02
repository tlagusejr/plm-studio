package studio.plm.it.mysql

import org.junit.jupiter.api.Tag
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.TestPropertySource
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.it.pdm.PdmChangeListPageHttpTest
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmListPageHttpTest
import studio.plm.it.pdm.change.EcnSourceHistoryHttpTest
import studio.plm.it.pdm.change.IssuedSourceSwitchHttpTest
import studio.plm.it.pdm.change.RequiredSourceSwitchHttpTest
import studio.plm.it.project.DashboardPageHttpTest
import studio.plm.it.project.GateObserver
import studio.plm.pms.api.fake.EnableApprovalScopeProbe

/**
 * test 프로파일은 그대로 두고 데이터소스만 전용 MySQL로 바꾼다.
 * mysql 프로파일은 문서 저장소를 끄므로 문서를 쓰는 시험에는 쓸 수 없다.
 */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@TestPropertySource(properties = [
    "spring.datasource.url=\${DB_URL}",
    "spring.datasource.username=\${DB_USER}",
    "spring.datasource.password=\${DB_PASSWORD}",
    "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
    "spring.datasource.hikari.connection-init-sql=SET SESSION innodb_lock_wait_timeout=5",
])
annotation class MysqlDataSource

// H2 시험의 단언을 그대로 물려받아 실제 MySQL에서 실행한다.

@Tag("mysql")
@PdmIntegrationTest
@MysqlDataSource
class MysqlPdmListPageHttpTest : PdmListPageHttpTest()

@Tag("mysql")
@PdmIntegrationTest
@MysqlDataSource
class MysqlPdmChangeListPageHttpTest : PdmChangeListPageHttpTest()

@Tag("mysql")
@PdmIntegrationTest
@MysqlDataSource
class MysqlEcnSourceHistoryHttpTest(@Autowired jdbc: JdbcTemplate) : EcnSourceHistoryHttpTest(jdbc)

@Tag("mysql")
@PdmIntegrationTest
@MysqlDataSource
class MysqlIssuedSourceSwitchHttpTest : IssuedSourceSwitchHttpTest()

@Tag("mysql")
@PdmIntegrationTest
@MysqlDataSource
class MysqlRequiredSourceSwitchHttpTest(@Autowired jdbc: JdbcTemplate) : RequiredSourceSwitchHttpTest(jdbc)

@Tag("mysql")
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
@MysqlDataSource
class MysqlDashboardPageHttpTest : DashboardPageHttpTest()
