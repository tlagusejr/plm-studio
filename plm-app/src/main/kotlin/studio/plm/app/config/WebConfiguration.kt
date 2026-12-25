package studio.plm.app.config

import org.springframework.context.annotation.Configuration
import org.springframework.web.method.support.HandlerMethodArgumentResolver
import org.springframework.web.servlet.config.annotation.InterceptorRegistry
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer
import studio.plm.app.web.ActorArgumentResolver
import studio.plm.app.web.ActorInterceptor
import studio.plm.app.web.ExpectedVersionArgumentResolver

@Configuration
class WebConfiguration(private val actorInterceptor: ActorInterceptor) : WebMvcConfigurer {

    /** /api/v1 전체를 보호한다. 공개 경로는 인증 진입점과 데모 사용자 목록뿐이다. */
    override fun addInterceptors(registry: InterceptorRegistry) {
        registry.addInterceptor(actorInterceptor)
            .addPathPatterns("/api/v1/**")
            .excludePathPatterns(
                "/api/v1/demo/users",
                "/api/v1/auth/mode",
                "/api/v1/auth/login",
                "/api/v1/auth/logout",
            )
    }

    override fun addArgumentResolvers(resolvers: MutableList<HandlerMethodArgumentResolver>) {
        resolvers += ActorArgumentResolver()
        resolvers += ExpectedVersionArgumentResolver()
    }
}
