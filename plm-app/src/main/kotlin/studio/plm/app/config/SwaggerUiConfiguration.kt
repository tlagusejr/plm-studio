package studio.plm.app.config

import org.springframework.boot.autoconfigure.condition.ConditionalOnResource
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Profile
import org.springframework.http.CacheControl
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry
import org.springframework.web.servlet.config.annotation.ViewControllerRegistry
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer

/**
 * 개발용 Swagger UI. docs의 PMS·PDM 계약을 그대로 보여 준다.
 *
 * 화면과 명세 파일은 bootRun과 테스트의 클래스패스에만 있고 bootJar에는 들어가지 않는다(plm-app/build.gradle.kts).
 * 화면 파일이 없거나, 있더라도 local·test 밖의 프로파일이면 경로를 등록하지 않아 404다.
 */
@Configuration
@Profile("(local | test) & !prod")
@ConditionalOnResource(resources = ["classpath:/swagger-ui/index.html"])
class SwaggerUiConfiguration : WebMvcConfigurer {
    override fun addResourceHandlers(registry: ResourceHandlerRegistry) {
        // 명세를 고치고 다시 띄웠을 때 브라우저가 이전 파일을 쓰지 않게 한다.
        registry.addResourceHandler("/swagger-ui/**").addResourceLocations("classpath:/swagger-ui/").setCacheControl(CacheControl.noCache())
    }

    override fun addViewControllers(registry: ViewControllerRegistry) {
        registry.addRedirectViewController("/swagger-ui", "/swagger-ui/index.html")
        registry.addRedirectViewController("/swagger-ui/", "/swagger-ui/index.html")
    }
}
