package studio.plm.it.setting

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.MethodOrderer
import org.junit.jupiter.api.Order
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestMethodOrder
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.TestPropertySource
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.cache.CacheWarmupRunner
import studio.plm.core.cache.PlmCacheNames.SYSTEM_SETTINGS_ALL
import studio.plm.core.cache.PlmCacheNames.SYSTEM_SETTINGS_PUBLIC
import studio.plm.core.cache.PlmCacheProvider
import studio.plm.core.cache.WarmupStatus
import studio.plm.core.setting.CoreSystemSettingRepository
import studio.plm.core.setting.SettingCacheWarmupContributor
import studio.plm.core.setting.SystemSettingKey
import studio.plm.core.setting.SystemSettingService
import studio.plm.it.core.CoreIntegrationTest
import studio.plm.it.pdm.PdmFixture

@CoreIntegrationTest
@TestMethodOrder(MethodOrderer.OrderAnnotation::class)
@TestPropertySource(properties = [
    "plm.demo-mode.enabled=true", "plm.demo-mode.seed=true",
    "plm.cache.provider=caffeine", "plm.cache.warmup-enabled=true",
])
class SystemSettingHttpTest(
    @Autowired private val settings: SystemSettingService,
    @Autowired private val repository: CoreSystemSettingRepository,
    @Autowired private val cache: PlmCacheProvider,
    @Autowired private val warmup: CacheWarmupRunner,
    @Autowired private val tx: TransactionTemplate,
    @Autowired private val jdbc: JdbcTemplate,
) : PdmFixture() {
    private val slots = listOf(SYSTEM_SETTINGS_PUBLIC, SYSTEM_SETTINGS_ALL)
    private val adminPath = "/admin/settings"
    private val publicPath = "/settings/public"
    private val banner = "UI_NOTICE_BANNER"
    private val size = "UI_DEFAULT_PAGE_SIZE"

    private fun put(key: String, value: Any?, version: Long? = 0, user: String? = "admin") =
        call("PUT", "$adminPath/$key", user, version, mapOf("value" to value))

    private fun all() = call("GET", adminPath, "admin").expect(200)["items"]
    private fun public() = call("GET", publicPath, "pm").expect(200)
    private fun generations() = slots.map(cache::evictionGeneration)

    @Test
    @Order(1)
    fun `기동 워밍업과 첫 HTTP 조회는 네 키를 반환하고 SQL이 없다`() {
        slots.forEach { assertThat(warmup.stateFor(it).status).isEqualTo(WarmupStatus.SUCCEEDED) }
        val reads = sql.capture {
            assertThat(all().map { it["key"].asText() }).containsExactlyElementsOf(SystemSettingKey.entries.map { it.name })
            assertThat(public()[banner].asText()).isEmpty()
            assertThat(public()[size].intValue()).isEqualTo(20)
        }
        assertThat(reads.statements).isEmpty()
    }

    @Test
    fun `인증과 ADMIN 권한을 요구하고 If-Match 누락과 임의 키를 거절한다`() {
        call("GET", publicPath, null).expect(401, "UNAUTHENTICATED")
        call("GET", adminPath, null).expect(401, "UNAUTHENTICATED")
        put(banner, "공지", user = null).expect(401, "UNAUTHENTICATED")
        call("GET", adminPath, "pm").expect(403, "FORBIDDEN")
        put(banner, "공지", user = "pm").expect(403, "FORBIDDEN")
        put(banner, "공지", null).expect(400, "INVALID_INPUT")
        listOf("AUTH_PASSWORD", banner.lowercase(), "UNKNOWN").forEach { put(it, "").expect(404, "NOT_FOUND") }
    }

    @Test
    fun `정수와 문자열을 강제하고 설정별 경계와 추가 필드를 검증한다`() {
        val initial = generations()
        listOf(null, "20", 9, 101, 20.1, true, listOf(20), 4294967316L).forEach { put(size, it).expect(400, "INVALID_INPUT") }
        val version = all().single { it["key"].asText() == banner }["version"].asLong()
        listOf(null, false, 1, mapOf("value" to "문자"), "가".repeat(301)).forEach { put(banner, it, version).expect(400, "INVALID_INPUT") }
        put("UPLOAD_POLICY_NOTICE", "가".repeat(1001)).expect(400, "INVALID_INPUT")
        call("PUT", "$adminPath/$size", "admin", 0, mapOf("value" to 20, "isPublic" to false)).expect(400)
        assertThat(generations()).isEqualTo(initial)
        assertThat(put(size, 10).expect(200)["value"].intValue()).isEqualTo(10)
        assertThat(put(size, 100, 1).expect(200)["value"].intValue()).isEqualTo(100)
        put("UPLOAD_POLICY_NOTICE", "가".repeat(1000)).expect(200)
    }

    @Test
    fun `저장 직후 두 캐시가 비고 새 값과 감사 한 건이 조회되며 이전 버전은 409다`() {
        all()
        public()
        val initial = generations()
        val message = "공".repeat(300)
        val saved = put(banner, message).expect(200)
        assertThat(saved["version"].asLong()).isEqualTo(1)
        assertThat(saved["isPublic"].asBoolean()).isTrue()
        assertThat(generations()).isEqualTo(initial.map { it + 1 })
        assertThat(sql.capture { assertThat(public()[banner].asText()).isEqualTo(message) }.selectCount).isEqualTo(1)
        assertThat(sql.capture { assertThat(all().single { it["key"].asText() == banner }).isEqualTo(saved) }.selectCount).isEqualTo(1)
        put(banner, "덮어쓰기").expect(409, "STALE_VERSION")
        assertThat(sql.capture { all(); public() }.statements).isEmpty()
        val entry = call("GET", "/admin/audit", "admin").expect(200)["items"].single { it["subjectRef"]["entityId"].asText() == banner }
        assertThat(entry["subjectRef"]["module"].asText()).isEqualTo("CORE")
        assertThat(entry["subjectRef"]["entityType"].asText()).isEqualTo("SETTING")
        assertThat(entry["action"].asText()).isEqualTo("SETTING_UPDATED")
        assertThat(entry["beforeState"].asText()).isEmpty()
        assertThat(entry["afterState"].asText()).isEqualTo(message)
        put(banner, "", 1).expect(200)
        assertThat(public()[banner].asText()).isEmpty()
    }

    @Test
    fun `쓰기 중 공개 필터와 미커밋 값을 DB에서 읽고 롤백하면 캐시와 감사에 남지 않는다`() {
        val actor = users.findActiveActor("admin")!!
        val key = SystemSettingKey.SESSION_IDLE_NOTICE
        val before = public()
        val adminBefore = all()
        val initial = generations()
        tx.executeWithoutResult { status ->
            jdbc.update("update core_system_setting set is_public = false where setting_key = ?", key.name)
            settings.update(actor, key.name, 0, "미커밋")
            assertThat(settings.list(actor).single { it.key == key }.value).isEqualTo("미커밋")
            assertThat(settings.publicSettings()).doesNotContainKey(key)
            slots.forEach { assertThat(warmup.warmup(it).totalLoadedCount).isZero() }
            assertThat(generations()).isEqualTo(initial)
            status.setRollbackOnly()
        }
        assertThat(generations()).isEqualTo(initial)
        assertThat(sql.capture {
            assertThat(public()).isEqualTo(before)
            assertThat(all()).isEqualTo(adminBefore)
        }.statements).isEmpty()
        assertThat(jdbc.queryForObject("select count(*) from core_audit_log where subject_id = ?", Int::class.java, key.name)).isZero()
    }

    @Test
    fun `워밍업 중 무효화한 키에 이전 세대가 적재되지 않는다`() {
        val interrupted = object : PlmCacheProvider by cache {
            override fun putIfCurrent(cacheName: String, key: String, value: Any, expectedGeneration: Long): Boolean {
                cache.evict(cacheName, key)
                return cache.putIfCurrent(cacheName, key, value, expectedGeneration)
            }
        }
        assertThat(SettingCacheWarmupContributor(repository, interrupted).warmup()).isZero()
        assertThat(sql.capture { all(); public() }.selectCount).isEqualTo(2)
        assertThat(sql.capture { all(); public() }.statements).isEmpty()
    }
}
