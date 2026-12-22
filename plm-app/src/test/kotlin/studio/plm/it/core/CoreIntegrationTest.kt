package studio.plm.it.core

import org.springframework.boot.autoconfigure.EnableAutoConfiguration
import org.springframework.boot.autoconfigure.domain.EntityScan
import org.springframework.boot.context.properties.ConfigurationPropertiesScan
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.ComponentScan
import org.springframework.context.annotation.Import
import org.springframework.data.jpa.repository.config.EnableJpaRepositories
import org.springframework.test.context.ActiveProfiles
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.pms.api.PmsApprovalScopeReader
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import studio.plm.pms.api.fake.EnablePmsPortFakes

/**
 * W1 전용 테스트 앱. core와 앱 공통 구성만 올리고 PMS 구현은 스캔하지 않으며 포트는 fake로 채운다.
 *
 * 전체 앱 테스트의 컴포넌트 스캔에 걸리지 않도록 @Configuration을 붙이지 않는다.
 */
@EnableAutoConfiguration
@EntityScan("studio.plm.core")
@EnableJpaRepositories("studio.plm.core")
@ComponentScan("studio.plm.core", "studio.plm.app")
@ConfigurationPropertiesScan("studio.plm.app")
@Import(PmsApprovalScopeReader::class, SqlCaptureConfiguration::class)
@EnablePmsPortFakes
@EnableApprovalScopeProbe
class CoreItApplication

/** 데모 모드가 꺼진 기본 상태의 W1 통합 테스트. 스위치는 @TestPropertySource로 켠다. */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@SpringBootTest(classes = [CoreItApplication::class], properties = ["spring.flyway.locations=classpath:db/migration/core"])
@AutoConfigureMockMvc
@ActiveProfiles("test")
annotation class CoreIntegrationTest
