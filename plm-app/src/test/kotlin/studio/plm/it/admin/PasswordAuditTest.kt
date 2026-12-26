package studio.plm.it.admin

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.audit.AuditLogService
import studio.plm.core.audit.CoreAuditLog
import studio.plm.core.audit.CoreAuditLogRepository
import studio.plm.core.auth.AuthService
import studio.plm.core.auth.CoreAuthSessionRepository
import studio.plm.core.auth.CoreUserCredentialRepository
import studio.plm.core.auth.PasswordHasher
import studio.plm.core.cache.AfterCommitCacheEvictor
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserAdminService
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import java.time.Clock
import java.time.Instant
import java.util.UUID

abstract class PasswordAuditCases : PdmFixture() {
    @Autowired lateinit var logs: CoreAuditLogRepository
    @Autowired lateinit var credentials: CoreUserCredentialRepository
    @Autowired lateinit var audit: AuditLogService

    private val initial = "AUTH_INITIAL_PASSWORD_SET"
    private val reset = "AUTH_PASSWORD_RESET"
    protected fun password() = "a1" + UUID.randomUUID()

    @Test
    fun `생성 시에만 최초 부여를 기록하고 나중에 처음 부여한 경우에도 초기화 한 건만 남긴다`() {
        val admin = login(SystemRole.ADMIN)
        val actorId = uid(admin)
        val input = mapOf("displayName" to "합성 사용자", "systemRole" to "USER")
        fun create(extra: Map<String, String>): String {
            val body = input + ("login" to UUID.randomUUID().toString()) + extra
            return call("POST", "/admin/users", admin, body = body).expect(201)["id"].asText()
        }
        val omitted = create(emptyMap())
        val empty = create(mapOf("initialPassword" to ""))
        val assigned = create(mapOf("initialPassword" to password()))
        assertThat(credentials.existsById(omitted)).isFalse()
        assertThat(credentials.existsById(empty)).isFalse()
        assertThat(credentials.findById(assigned).get().mustChangePassword).isTrue()
        val auth = audit.list(AuthService.AUTH_SCOPE).filter { it.actorId == actorId }.single()
        assertThat(auth.action).isEqualTo(initial)
        assertThat(auth.subjectRef).isEqualTo(ExternalArtifactRef("CORE", "USER", assigned))
        assertThat(auth.beforeState).isNull()
        assertThat(auth.afterState).isNull()

        for (id in listOf(omitted, assigned)) {
            call("POST", "/admin/users/$id/password-reset", admin, body = mapOf("newPassword" to password())).expect(204)
            assertThat(credentials.findById(id).get().mustChangePassword).isTrue()
        }
        call("GET", "/admin/audit", login()).expect(403)
        val rows = call("GET", "/admin/audit", admin).expect(200)["items"].filter { it["actorId"].asText() == actorId }
        fun actions(id: String) = rows.filter { it["subjectRef"]["entityId"].asText() == id }.map { it["action"].asText() }
        assertThat(actions(empty)).containsExactly("USER_CREATED")
        assertThat(actions(omitted)).containsExactlyInAnyOrder("USER_CREATED", reset)
        assertThat(actions(assigned)).containsExactlyInAnyOrder("USER_CREATED", initial, reset)
        val created = rows.single { it["action"].asText() == "USER_CREATED" && it["subjectRef"]["entityId"].asText() == assigned }
        assertThat(auth.traceId).isNotBlank().isEqualTo(created["traceId"].asText())
        rows.filter { it["action"].asText() != "USER_CREATED" }.forEach {
            assertThat(it.path("beforeState").asText("")).isEmpty()
            assertThat(it.path("afterState").asText("")).isEmpty()
        }
    }

    @Transactional
    @Test
    fun `다른 모듈과 로그인 결과 로그아웃 본인 변경을 제한 전에 제외하고 모든 관리 범위를 시각과 ID 역순으로 합친다`() {
        val admin = users.findActiveActor(login(SystemRole.ADMIN))!!
        val subject = ExternalArtifactRef("CORE", "USER", admin.userId)
        val time = Instant.parse("2035-05-01T00:00:00Z")
        fun insert(scope: String, action: String, second: Long, module: String = "CORE") = logs.save(
            CoreAuditLog(admin.userId, ScopeRef(module, scope), subject, action, null, "internal", null, time.plusSeconds(second)),
        )
        val visible = List(201) { insert("USERS", "USER_CREATED", it.toLong()) } + listOf(
            insert("CACHE", "CACHE_EVICT", 202), insert("SETTING", "SETTING_UPDATED", 202),
            insert("CODE", "CODE_ITEM_CREATED", 202), insert("AUTH", initial, 202), insert("AUTH", reset, 202),
        )
        listOf("AUTH_LOGIN_SUCCESS", "AUTH_LOGIN_FAILED", "AUTH_LOGOUT", "AUTH_PASSWORD_CHANGED", "AUTH_OTHER").forEach {
            insert("AUTH", it, 203)
        }
        insert("AUTH", reset, 203, "PMS")
        insert("OTHER", initial, 203)
        val rows = call("GET", "/admin/audit", admin.login).expect(200)["items"]
        val expected = visible.sortedWith(compareByDescending<CoreAuditLog> { it.occurredAt }.thenByDescending { it.id }).take(200)
        assertThat(rows.map { it["id"].asText() }).containsExactlyElementsOf(expected.map { it.id })
        assertThat(rows.take(5).map { it.path("afterState").asText("") }).containsExactlyInAnyOrder("", "", "internal", "internal", "internal")
    }
}

@PdmIntegrationTest
class PasswordAuditTest(
    @Autowired private val repository: CoreUserRepository,
    @Autowired private val sessions: CoreAuthSessionRepository,
    @Autowired private val hasher: PasswordHasher,
    @Autowired private val evictor: AfterCommitCacheEvictor,
    @Autowired private val clock: Clock,
    @Autowired private val tx: PlatformTransactionManager,
) : PasswordAuditCases() {
    @Test
    fun `두 번째 감사까지 저장한 뒤 실패하면 사용자 자격 증명과 감사 두 건이 모두 롤백된다`() {
        val admin = users.findActiveActor(login(SystemRole.ADMIN))!!
        val name = UUID.randomUUID().toString()
        val attempted = mutableListOf<CoreAuditLog>()
        val failing = object : CoreAuditLogRepository by logs {
            override fun save(entity: CoreAuditLog): CoreAuditLog {
                attempted += logs.saveAndFlush(entity)
                if (attempted.size == 2) error("감사 저장 실패")
                return entity
            }
        }
        val service = UserAdminService(repository, users, AuditLogService(failing, clock), sessions, credentials, hasher, evictor, clock, tx)
        assertThatThrownBy { service.create(admin, name, "합성 사용자", SystemRole.USER, password()) }.hasMessage("감사 저장 실패")
        assertThat(users.findByLogin(name)).isNull()
        assertThat(credentials.existsById(attempted.first().toView().subjectRef.entityId)).isFalse()
        for (scope in listOf(ScopeRef("CORE", "USERS"), AuthService.AUTH_SCOPE)) {
            assertThat(audit.list(scope).filter { it.actorId == admin.userId }).isEmpty()
        }
    }
}
