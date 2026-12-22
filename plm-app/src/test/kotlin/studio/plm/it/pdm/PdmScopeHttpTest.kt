package studio.plm.it.pdm

import jakarta.persistence.EntityManagerFactory
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatCode
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.flywaydb.core.Flyway
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.ApplicationContext
import org.springframework.mock.env.MockEnvironment
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.web.multipart.MaxUploadSizeExceededException
import org.springframework.web.multipart.MultipartException
import org.springframework.web.multipart.support.MissingServletRequestPartException
import studio.plm.app.config.StartupSafetyGuard
import studio.plm.app.demo.DemoSeedService
import studio.plm.app.web.GlobalExceptionHandler
import studio.plm.core.approval.ApprovalDecisionHandler
import studio.plm.core.approval.ApprovalScopeReader
import studio.plm.core.common.ModuleCodes
import studio.plm.core.link.ObjectRefResolver
import studio.plm.core.revision.RevisionScheme
import studio.plm.core.user.SystemRole
import studio.plm.pdm.api.PdmDemoFixtures
import studio.plm.pdm.shared.PdmVaultProperties

@PdmIntegrationTest
class PdmScopeHttpTest(
    @Autowired private val context: ApplicationContext,
    @Autowired private val seeds: DemoSeedService,
) : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `전체 마이그레이션과 JPA validate를 통과하고 모듈 SPI가 하나씩 등록된다`() {
        val flyway = context.getBean(Flyway::class.java)
        assertThat(flyway.validateWithResult().validationSuccessful).isTrue()
        assertThat(flyway.info().pending()).isEmpty()
        assertThat(flyway.info().applied().map { it.version.version }).startsWith(
            "202612220100", "202612220200", "202612220201", "202612220202", "202612220203", "202612230000",
        )
        assertThat(context.getBean(EntityManagerFactory::class.java).metamodel.entities.map { it.name }).contains("PdmScope", "PdmScopeMember")
        listOf(ModuleCodes.PMS, ModuleCodes.PDM).forEach { module ->
            assertThat(context.getBeansOfType(ApprovalDecisionHandler::class.java).values.filter { it.supports(module) }).hasSize(1)
            assertThat(context.getBeansOfType(ApprovalScopeReader::class.java).values.filter { it.supports(module) }).hasSize(1)
            assertThat(context.getBeansOfType(RevisionScheme::class.java).values.filter { it.module == module }).hasSize(1)
        }
        assertThat(context.getBeansOfType(ObjectRefResolver::class.java).values.filter { it.module == ModuleCodes.PDM }).hasSize(1)
    }

    @Test
    fun `목록과 상세, 멤버와 감사 모두 같은 접근 범위를 따른다`() {
        val admin = login(SystemRole.ADMIN)
        assertThat(get(scope)["myRole"].asText()).isEqualTo("VIEWER")
        assertThat(call("GET", scope.path, admin).expect(200)["myRole"].isNull).isTrue()
        assertThat(ids(scope.viewer)).containsExactly(scope.id)
        assertThat(ids(scope.outsider)).isEmpty()
        assertThat(get(scope, "/members")["items"]).hasSize(6)
        assertThat(get(scope, "/audit")["items"].map { it["action"].asText() }).contains("PDM_SCOPE_CREATED", "PDM_MEMBER_PUT")
        listOf("", "/members", "/audit").forEach { suffix ->
            call("GET", scope.path + suffix, scope.outsider).expect(403, "FORBIDDEN")
            call("GET", "/pdm/scopes/none$suffix", scope.viewer).expect(404, "NOT_FOUND")
            call("GET", scope.path + suffix, null).expect(401, "UNAUTHENTICATED")
        }
        call("PATCH", scope.path, scope.manager).expect(405, "METHOD_NOT_ALLOWED")
    }

    @Test
    fun `쓰기는 헤더 형식, 존재, 권한, 버전 순으로 확인한다`() {
        val target = "${scope.path}/members/${uid(scope.viewer)}"
        val body = mapOf("role" to "EDITOR")
        assertThat(call("PUT", target, scope.manager, null, body).expect(400)["violations"][0]["code"].asText()).isEqualTo("IF_MATCH_REQUIRED")
        call("PUT", target, scope.manager, scope.version, mapOf("role" to "KING")).expect(400, "INVALID_INPUT")
        call("PUT", target, scope.editor, 0, body).expect(403, "FORBIDDEN")
        call("DELETE", "${scope.path}/members/none", scope.manager, 0).expect(404, "NOT_FOUND")
        call("PUT", target, scope.manager, scope.version - 1, body).expect(409, "STALE_VERSION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        write(scope, "PUT", "/members/${uid(scope.viewer)}", body, scope.manager)
        call("POST", "/pdm/scopes", scope.manager, null, mapOf("code" to "한글", "name" to "x")).expect(400, "INVALID_INPUT")
        call("POST", "/pdm/scopes", scope.manager, null, mapOf("code" to get(scope)["code"].asText().lowercase(), "name" to "x")).expect(409, "DUPLICATE")
    }

    @Test
    fun `같은 버전의 동시 쓰기는 하나만 성공한다`() {
        fun put(role: String) = call("PUT", "${scope.path}/members/${uid(scope.viewer)}", scope.manager, scope.version, mapOf("role" to role))
        val results = race({ put("EDITOR") }, { put("APPROVER") })
        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        assertThat(results.single { it.status == 409 }.json["code"].asText()).isEqualTo("STALE_VERSION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
    }

    @Test
    fun `데모 시드는 PDM 범위를 한 번만 만들고 사용자 변경을 덮어쓰지 않는다`() {
        seeds.seedAll()
        val seeded = call("GET", "/pdm/scopes", "engineer").expect(200)["items"].single { it["code"].asText() == PdmDemoFixtures.SCOPE_MAIN }
        assertThat(seeded["myRole"].asText()).isEqualTo("EDITOR")
        seeds.seedAll()
        assertThat(call("GET", "/pdm/scopes/${seeded["id"].asText()}", "engineer").expect(200)["scopeVersion"]).isEqualTo(seeded["scopeVersion"])
        assertThat(ids("outsider")).isEmpty()
    }

    @Test
    fun `로컬 저장소는 local과 test에서만 켜지고 저장 루트가 필요하다`() {
        val vault = context.getBean(PdmVaultProperties::class.java)
        assertThat(vault.enabled).isTrue()
        assertThat(vault.root).contains("plm-vault-")
        assertThat(vault.maxFileBytes).isEqualTo(20L * 1024 * 1024)
        fun env(profile: String, root: String?) = MockEnvironment().apply {
            setActiveProfiles(*profile.split(",").toTypedArray())
            setProperty("spring.datasource.url", "jdbc:mysql://db/plm")
            setProperty("plm.pdm.vault.enabled", "true")
            root?.let { setProperty("plm.pdm.vault.root", it) }
        }
        assertThatCode { StartupSafetyGuard.verify(env("local", "x")) }.doesNotThrowAnyException()
        listOf("prod" to "x", "mysql" to "x", "local" to null).forEach { (profile, root) ->
            assertThatThrownBy { StartupSafetyGuard.verify(env(profile, root)) }.isInstanceOf(IllegalStateException::class.java)
        }
    }

    @Test
    fun `업로드 형식과 크기 오류는 500이 아니라 400이다`() {
        val handler = GlobalExceptionHandler()
        val request = MockHttpServletRequest()
        val large = handler.uploadTooLarge(MaxUploadSizeExceededException(1), request)
        assertThat(large.statusCode.value()).isEqualTo(400)
        assertThat(large.body!!.violations.single().code.name).isEqualTo("FILE_TOO_LARGE")
        assertThat(handler.missingPart(MissingServletRequestPartException("file"), request).body!!.violations.single().field).isEqualTo("file")
        assertThat(handler.badRequest(MultipartException("깨진 본문"), request).statusCode.value()).isEqualTo(400)
    }

    private fun ids(login: String) = call("GET", "/pdm/scopes", login).expect(200)["items"].map { it["id"].asText() }.filter { login == "outsider" || it == scope.id }
}
