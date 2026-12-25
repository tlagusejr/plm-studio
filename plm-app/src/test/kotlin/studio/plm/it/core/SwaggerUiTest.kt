package studio.plm.it.core

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.autoconfigure.ImportAutoConfiguration
import org.springframework.boot.autoconfigure.web.servlet.DispatcherServletAutoConfiguration
import org.springframework.boot.autoconfigure.web.servlet.ServletWebServerFactoryAutoConfiguration
import org.springframework.boot.autoconfigure.web.servlet.WebMvcAutoConfiguration
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.test.context.FilteredClassLoader
import org.springframework.context.annotation.Import
import org.springframework.core.io.ClassPathResource
import org.springframework.core.io.DefaultResourceLoader
import org.springframework.core.io.ResourceLoader
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import studio.plm.app.config.SwaggerUiConfiguration
import java.io.File
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse

/** 개발용 Swagger UI가 계약 파일을 그대로 보여 주고, local·test 밖에서는 닫혀 있는지 확인한다. */
@CoreIntegrationTest
class SwaggerUiTest(@Autowired private val mvc: MockMvc) {

    @Test
    fun `화면을 열고 docs의 두 계약을 바이트까지 그대로 내려준다`() {
        mvc.get("/swagger-ui").andExpect { redirectedUrl("/swagger-ui/index.html") }
        mvc.get("/swagger-ui/index.html").andExpect { status { isOk() } }
        mvc.get("/swagger-ui/swagger-ui-bundle.js").andExpect { status { isOk() } }

        val initializer = mvc.get("/swagger-ui/swagger-initializer.js").andReturn().response.contentAsString
        mapOf("pms.yaml" to "docs/openapi.yaml", "pdm.yaml" to "docs/pdm/openapi.yaml").forEach { (served, source) ->
            assertThat(initializer).contains("url: '$served'")
            val body = mvc.get("/swagger-ui/$served").andExpect { status { isOk() } }.andReturn().response.contentAsByteArray
            assertThat(body).describedAs(served).isEqualTo(File(System.getProperty("plm.repo.root"), source).readBytes())
        }
    }

    @Test
    fun `local과 test 밖에서는 파일이 클래스패스에 있어도 화면과 명세가 404다`() {
        FILES.forEach { assertThat(ClassPathResource(it).exists()).describedAs(it).isTrue() }

        listOf("local", "test").forEach { assertThat(statuses(it)).describedAs(it).containsExactly(302, 200, 200, 200, 200) }
        listOf("prod", "mysql", "default").forEach { assertThat(statuses(it)).describedAs(it).containsOnly(404) }
    }

    @Test
    fun `화면 파일이 없는 배포 파일에서는 local이어도 없는 화면으로 넘기지 않고 404다`() {
        val withoutUi = DefaultResourceLoader(FilteredClassLoader(ClassPathResource("swagger-ui/index.html")))

        assertThat(statuses("local", withoutUi)).containsOnly(404)
    }

    /**
     * 실제 프로파일 설정과 내장 톰캣으로 웹 계층만 띄운다. DB 빈이 없어 prod도 MySQL 없이 확인할 수 있다.
     * MockMvc는 서블릿 컨텍스트 루트를 클래스패스로 읽어 닫힌 파일도 200으로 보이므로 쓰지 않는다.
     */
    private fun statuses(profile: String, resources: ResourceLoader = DefaultResourceLoader()): List<Int> =
        SpringApplicationBuilder(SwaggerUiWebOnly::class.java).resourceLoader(resources).profiles(profile).run(
            "--server.port=0", "--server.address=127.0.0.1", "--logging.level.root=WARN",
            "--DB_URL=jdbc:mysql://127.0.0.1:1/none", "--DB_USER=u", "--DB_PASSWORD=x",
        ).use { context ->
            val port = context.environment.getProperty("local.server.port")
            val client = HttpClient.newHttpClient()
            (listOf("/swagger-ui") + FILES).map { path ->
                client.send(HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path")).build(), HttpResponse.BodyHandlers.discarding()).statusCode()
            }
        }

    private companion object {
        val FILES = listOf("/swagger-ui/index.html", "/swagger-ui/swagger-ui-bundle.js", "/swagger-ui/pms.yaml", "/swagger-ui/pdm.yaml")
    }
}

/** 전체 앱 테스트의 컴포넌트 스캔에 걸리지 않도록 @Configuration을 붙이지 않는다. */
@ImportAutoConfiguration(
    ServletWebServerFactoryAutoConfiguration::class, DispatcherServletAutoConfiguration::class, WebMvcAutoConfiguration::class,
)
@Import(SwaggerUiConfiguration::class)
class SwaggerUiWebOnly
