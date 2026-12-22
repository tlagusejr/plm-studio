package studio.plm.core.testkit

import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import javax.sql.DataSource

/** `@Import(SqlCaptureConfiguration::class)`로 앱 DataSource를 기록 프록시로 감싼다. */
@TestConfiguration(proxyBeanMethods = false)
class SqlCaptureConfiguration {
    companion object {
        private const val CAPTURE_BEAN = "sqlCountCapture"

        @JvmStatic
        @Bean(CAPTURE_BEAN)
        fun sqlCountCapture() = SqlCountCapture()

        @JvmStatic
        @Bean
        fun sqlCaptureDataSourcePostProcessor(beans: org.springframework.beans.factory.BeanFactory): BeanPostProcessor =
            object : BeanPostProcessor {
                override fun postProcessAfterInitialization(bean: Any, beanName: String): Any =
                    if (bean is DataSource) beans.getBean(CAPTURE_BEAN, SqlCountCapture::class.java).wrap(bean) else bean
            }
    }
}
