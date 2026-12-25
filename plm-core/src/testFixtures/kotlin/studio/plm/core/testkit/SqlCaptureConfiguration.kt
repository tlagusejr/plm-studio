package studio.plm.core.testkit

import org.springframework.beans.factory.BeanFactory
import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.ApplicationListener
import org.springframework.context.annotation.Bean
import org.springframework.test.context.event.AfterTestMethodEvent
import org.springframework.test.context.event.BeforeTestMethodEvent
import org.springframework.test.context.event.TestContextEvent
import javax.sql.DataSource

/** `@Import(SqlCaptureConfiguration::class)`로 앱 DataSource를 기록 프록시로 감싸고 테스트 메서드 경계마다 기록을 비운다. */
@TestConfiguration(proxyBeanMethods = false)
class SqlCaptureConfiguration {
    companion object {
        private const val CAPTURE_BEAN = "sqlCountCapture"

        @JvmStatic
        @Bean(CAPTURE_BEAN)
        fun sqlCountCapture() = SqlCountCapture()

        @JvmStatic
        @Bean
        fun sqlCaptureDataSourcePostProcessor(beans: BeanFactory): BeanPostProcessor =
            object : BeanPostProcessor {
                override fun postProcessAfterInitialization(bean: Any, beanName: String): Any =
                    if (bean is DataSource) beans.getBean(CAPTURE_BEAN, SqlCountCapture::class.java).wrap(bean) else bean
            }

        @JvmStatic
        @Bean
        fun sqlCaptureTestResetListener(capture: SqlCountCapture): ApplicationListener<TestContextEvent> =
            object : ApplicationListener<TestContextEvent> {
                override fun onApplicationEvent(event: TestContextEvent) {
                    if (event is BeforeTestMethodEvent || event is AfterTestMethodEvent) {
                        capture.clear()
                    }
                }
            }
    }
}
