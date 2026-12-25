package studio.plm.it.cache

import com.fasterxml.jackson.databind.ObjectMapper
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.MethodOrderer
import org.junit.jupiter.api.Order
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestMethodOrder
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.WebApplicationType
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.test.autoconfigure.actuate.observability.AutoConfigureObservability
import org.springframework.context.annotation.Bean
import org.springframework.http.MediaType
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import org.springframework.test.web.servlet.put
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.cache.CacheAdminService
import studio.plm.core.cache.CacheProperties
import studio.plm.core.cache.CacheSlotStats
import studio.plm.core.cache.CacheWarmupContributor
import studio.plm.core.cache.CacheWarmupRunner
import studio.plm.core.cache.PlmCacheNames
import studio.plm.core.cache.PlmCacheProvider
import studio.plm.core.cache.UserCacheWarmupContributor
import studio.plm.core.cache.WarmupStatus
import studio.plm.core.testkit.SqlCountCapture
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserAdminService
import studio.plm.core.user.UserService
import studio.plm.it.core.CoreItApplication
import studio.plm.it.core.CoreIntegrationTest
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@CoreIntegrationTest
@AutoConfigureObservability
@TestMethodOrder(MethodOrderer.OrderAnnotation::class)
@TestPropertySource(
    properties = [
        "plm.demo-mode.enabled=true",
        "plm.demo-mode.seed=true",
        "plm.cache.provider=caffeine",
        "plm.cache.warmup-enabled=true",
        "plm.cache.specs.active-actor-by-login.ttl=3m",
        "plm.cache.specs.active-actor-by-login.max-size=500",
    ],
)
class CacheIntegrationTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val mapper: ObjectMapper,
    @Autowired private val users: UserService,
    @Autowired private val userAdmin: UserAdminService,
    @Autowired private val coreUsers: CoreUserRepository,
    @Autowired private val cacheProvider: PlmCacheProvider,
    @Autowired private val warmupRunner: CacheWarmupRunner,
    @Autowired private val cacheProperties: CacheProperties,
    @Autowired private val sql: SqlCountCapture,
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val transactionManager: PlatformTransactionManager,
) {

    @Test
    @Order(1)
    fun `기동 워밍업 후 첫 사용자 조회는 SQL 0건으로 캐시 히트하고 슬롯 설정이 바인딩된다`() {
        assertThat(cacheProvider.providerName).isEqualTo("caffeine")
        assertThat(cacheProvider.enabled).isTrue()
        assertThat(cacheProperties.specFor(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN).ttl.toMinutes()).isEqualTo(3L)
        assertThat(cacheProperties.specFor(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN).maxSize).isEqualTo(500L)

        // 기동 워밍업이 1단계 3개 슬롯을 성공적으로 적재했는지 확인한다.
        listOf(
            PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN,
            PlmCacheNames.USER_VIEW_BY_LOGIN,
            PlmCacheNames.USER_LIST_ACTIVE,
        ).forEach { slot ->
            val state = warmupRunner.stateFor(slot)
            assertThat(state.status).describedAs(slot).isEqualTo(WarmupStatus.SUCCEEDED)
            assertThat(state.lastWarmedAt).describedAs(slot).isNotNull()
            assertThat(state.loadedCount).describedAs(slot).isGreaterThanOrEqualTo(7)
        }

        // 워밍업 직후 첫 조회에서 SQL이 0건이어야 한다.
        val firstLookup = sql.capture {
            assertThat(users.findActiveActor("admin")?.isAdmin).isTrue()
            assertThat(users.findActiveActor("  ADMIN  ")?.login).isEqualTo("admin")
            assertThat(users.findByLogin("pm")?.login).isEqualTo("pm")
            assertThat(users.listActive().map { it.login }).contains("admin", "pm")
        }
        assertThat(firstLookup.statements).describedAs(firstLookup.toString()).isEmpty()
    }

    @Test
    fun `캐시 초기화 후 1회차는 DB를 조회하고 2회차는 SQL 0건이며 금지 경로는 항상 DB를 조회한다`() {
        cacheProvider.clearAll()

        // 1회차: cache miss -> SQL 실행
        val firstActiveActor = sql.capture { assertThat(users.findActiveActor("pm")?.login).isEqualTo("pm") }
        assertThat(firstActiveActor.selectCount).isEqualTo(1)

        // 2회차: cache hit -> SQL 0건
        val secondActiveActor = sql.capture { assertThat(users.findActiveActor("PM")?.login).isEqualTo("pm") }
        assertThat(secondActiveActor.statements).isEmpty()

        // listActive: 1회차 miss -> 2회차 SQL 0건
        val firstList = sql.capture { assertThat(users.listActive()).isNotEmpty() }
        assertThat(firstList.selectCount).isEqualTo(1)
        val secondList = sql.capture { assertThat(users.listActive()).isNotEmpty() }
        assertThat(secondList.statements).isEmpty()

        // 절대 캐시 금지 경로: findActiveIds, listByActive는 반복 호출해도 항상 DB를 조회한다.
        val pmId = users.findActiveActor("pm")!!.userId
        val activeIds1 = sql.capture { assertThat(users.findActiveIds(listOf(pmId))).containsExactly(pmId) }
        val activeIds2 = sql.capture { assertThat(users.findActiveIds(listOf(pmId))).containsExactly(pmId) }
        assertThat(activeIds1.selectCount).isEqualTo(1)
        assertThat(activeIds2.selectCount).isEqualTo(1)

        val listByActive1 = sql.capture { assertThat(users.listByActive().first).isNotEmpty() }
        val listByActive2 = sql.capture { assertThat(users.listByActive().first).isNotEmpty() }
        assertThat(listByActive1.selectCount).isEqualTo(1)
        assertThat(listByActive2.selectCount).isEqualTo(1)
    }

    @Test
    fun `생성·역할·비활성 변경 커밋 직후 즉시 무효화되어 비활성 사용자는 다음 요청에서 즉시 401이다`() {
        val login = "cache-user-${UUID.randomUUID().toString().take(8)}"
        // 먼저 listActive를 캐시에 채운다.
        users.listActive()

        val created = users.create(login, "캐시 사용자", SystemRole.USER)
        // 생성 커밋 후 listActive가 무효화되어 새 사용자가 즉시 보인다.
        assertThat(users.listActive().map { it.login }).contains(login)

        // 새 사용자 캐시 적재 확인
        assertThat(users.findActiveActor(login)?.systemRole).isEqualTo(SystemRole.USER)
        val cachedHit = sql.capture { assertThat(users.findActiveActor(login)?.systemRole).isEqualTo(SystemRole.USER) }
        assertThat(cachedHit.statements).isEmpty()

        // 역할 변경(USER -> ADMIN) 커밋 직후 다음 요청에서 즉시 ADMIN 반영
        mvc.put("/api/v1/admin/users/${created.id}/role") {
            header("X-Demo-User", "admin")
            header("If-Match", "\"0\"")
            contentType = MediaType.APPLICATION_JSON
            content = """{"systemRole":"ADMIN"}"""
        }.andExpect { status { isOk() } }

        mvc.get("/api/v1/me") { header("X-Demo-User", login) }.andExpect {
            status { isOk() }
            jsonPath("$.systemRole") { value("ADMIN") }
        }
        // 관리자 전용 캐시 API도 즉시 접근 가능
        mvc.get("/api/v1/admin/cache/stats") { header("X-Demo-User", login) }.andExpect { status { isOk() } }

        // 비활성화 커밋 직후 다음 요청에서 즉시 401 UNAUTHENTICATED
        mvc.put("/api/v1/admin/users/${created.id}/active") {
            header("X-Demo-User", "admin")
            header("If-Match", "\"1\"")
            contentType = MediaType.APPLICATION_JSON
            content = """{"active":false}"""
        }.andExpect { status { isOk() } }

        mvc.get("/api/v1/me") { header("X-Demo-User", login) }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
        assertThat(users.listActive().map { it.login }).doesNotContain(login)
    }

    @Test
    fun `409 STALE_VERSION 또는 감사 기록 실패 롤백 시 기존 캐시는 유지된다`() {
        val login = "cache-rb-${UUID.randomUUID().toString().take(8)}"
        val created = users.create(login, "롤백 검증 사용자", SystemRole.USER)
        assertThat(users.findActiveActor(login)?.systemRole).isEqualTo(SystemRole.USER)

        // 1) 409 STALE_VERSION -> 캐시 유지 (SQL 0건 히트)
        mvc.put("/api/v1/admin/users/${created.id}/role") {
            header("X-Demo-User", "admin")
            header("If-Match", "\"99\"")
            contentType = MediaType.APPLICATION_JSON
            content = """{"systemRole":"ADMIN"}"""
        }.andExpect {
            status { isConflict() }
            jsonPath("$.code") { value("STALE_VERSION") }
        }

        val after409 = sql.capture { assertThat(users.findActiveActor(login)?.systemRole).isEqualTo(SystemRole.USER) }
        assertThat(after409.statements).isEmpty()

        // 2) 감사 기록 DB 제약 실패로 트랜잭션 롤백 -> afterCommit 미실행 -> 캐시 유지
        val adminActor = users.findActiveActor("admin")!!
        jdbc.execute("alter table core_audit_log add constraint ck_cache_it_reject check (actor_id <> '${adminActor.userId}')")
        try {
            assertThatThrownBy {
                userAdmin.changeRole(adminActor, created.id, 0L, SystemRole.ADMIN)
            }.isInstanceOf(Exception::class.java)
        } finally {
            jdbc.execute("alter table core_audit_log drop constraint ck_cache_it_reject")
        }

        val afterRollback = sql.capture { assertThat(users.findActiveActor(login)?.systemRole).isEqualTo(SystemRole.USER) }
        assertThat(afterRollback.statements).isEmpty()
    }

    @Test
    fun `Prometheus 엔드포인트에 Caffeine cache_gets_total 메트릭이 출력된다`() {
        // 최소 1건 이상의 캐시 히트를 발생시킨다.
        assertThat(users.findActiveActor("admin")).isNotNull()
        assertThat(users.findActiveActor("admin")).isNotNull()
        assertThat(users.listActive()).isNotEmpty()

        val response = mvc.get("/actuator/prometheus") {
            header("X-Demo-User", "admin")
        }.andExpect {
            status { isOk() }
        }.andReturn().response

        val body = response.contentAsString
        assertThat(body)
            .contains("cache_gets_total{")
            .contains("cache=\"active-actor-by-login\"")
            .contains("cache=\"user-view-by-login\"")
            .contains("cache=\"user-list-active\"")
            .contains("result=\"hit\"")
    }

    @Test
    fun `관리자 캐시 API는 권한을 구분하고 단건·전체 초기화 및 워밍업과 감사 로그를 기록한다`() {
        // 미인증 401, 일반 사용자 403
        mvc.get("/api/v1/admin/cache/stats").andExpect { status { isUnauthorized() }; jsonPath("$.code") { value("UNAUTHENTICATED") } }
        mvc.post("/api/v1/admin/cache/evict").andExpect { status { isUnauthorized() }; jsonPath("$.code") { value("UNAUTHENTICATED") } }
        mvc.post("/api/v1/admin/cache/warmup").andExpect { status { isUnauthorized() }; jsonPath("$.code") { value("UNAUTHENTICATED") } }

        mvc.get("/api/v1/admin/cache/stats") { header("X-Demo-User", "pm") }.andExpect { status { isForbidden() }; jsonPath("$.code") { value("FORBIDDEN") } }
        mvc.post("/api/v1/admin/cache/evict") { header("X-Demo-User", "pm") }.andExpect { status { isForbidden() }; jsonPath("$.code") { value("FORBIDDEN") } }
        mvc.post("/api/v1/admin/cache/warmup") { header("X-Demo-User", "pm") }.andExpect { status { isForbidden() }; jsonPath("$.code") { value("FORBIDDEN") } }

        // ADMIN 통계 조회
        val statsRes = mvc.get("/api/v1/admin/cache/stats") { header("X-Demo-User", "admin") }.andExpect {
            status { isOk() }
            jsonPath("$.provider") { value("caffeine") }
            jsonPath("$.enabled") { value(true) }
            jsonPath("$.warmupEnabled") { value(true) }
            jsonPath("$.caches.length()") { value(PlmCacheNames.ALL.size) }
        }.andReturn().response
        val statsJson = mapper.readTree(statsRes.contentAsString)
        assertThat(statsJson["caches"].map { it["name"].asText() }).containsExactlyElementsOf(PlmCacheNames.ALL)

        // 알 수 없는 캐시명 / 빈 문자열 -> 400 INVALID_INPUT
        listOf("""{"cacheName":"unknown-slot"}""", """{"cacheName":""}""").forEach { payload ->
            mvc.post("/api/v1/admin/cache/evict") {
                header("X-Demo-User", "admin")
                contentType = MediaType.APPLICATION_JSON
                content = payload
            }.andExpect {
                status { isBadRequest() }
                jsonPath("$.code") { value("INVALID_INPUT") }
                jsonPath("$.violations[0].field") { value("cacheName") }
            }
            mvc.post("/api/v1/admin/cache/warmup") {
                header("X-Demo-User", "admin")
                contentType = MediaType.APPLICATION_JSON
                content = payload
            }.andExpect {
                status { isBadRequest() }
                jsonPath("$.code") { value("INVALID_INPUT") }
                jsonPath("$.violations[0].field") { value("cacheName") }
            }
        }

        // 단건 초기화: active-actor-by-login만 비워지고 user-list-active는 유지된다.
        users.listActive()
        mvc.post("/api/v1/admin/cache/evict") {
            header("X-Demo-User", "admin")
            contentType = MediaType.APPLICATION_JSON
            content = """{"cacheName":"active-actor-by-login"}"""
        }.andExpect {
            status { isOk() }
            jsonPath("$.target") { value("active-actor-by-login") }
            jsonPath("$.evictedCaches[0]") { value("active-actor-by-login") }
        }
        assertThat(cacheProvider.statsFor(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN)!!.estimatedSize).isZero()
        assertThat(cacheProvider.statsFor(PlmCacheNames.USER_LIST_ACTIVE)!!.estimatedSize).isGreaterThan(0L)

        // 전체 초기화(빈 본문 허용)
        mvc.post("/api/v1/admin/cache/evict") {
            header("X-Demo-User", "admin")
        }.andExpect {
            status { isOk() }
            jsonPath("$.target") { value("ALL") }
            jsonPath("$.evictedCaches.length()") { value(PlmCacheNames.ALL.size) }
        }
        assertThat(cacheProvider.stats().sumOf { it.estimatedSize }).isZero()

        // 단건 워밍업
        mvc.post("/api/v1/admin/cache/warmup") {
            header("X-Demo-User", "admin")
            contentType = MediaType.APPLICATION_JSON
            content = """{"cacheName":"active-actor-by-login"}"""
        }.andExpect {
            status { isOk() }
            jsonPath("$.target") { value("active-actor-by-login") }
            jsonPath("$.warmedCaches[0]") { value("active-actor-by-login") }
        }
        val afterSingleWarmup = sql.capture { assertThat(users.findActiveActor("pm")?.login).isEqualTo("pm") }
        assertThat(afterSingleWarmup.statements).isEmpty()

        // 전체 워밍업
        mvc.post("/api/v1/admin/cache/warmup") {
            header("X-Demo-User", "admin")
            contentType = MediaType.APPLICATION_JSON
            content = "{}"
        }.andExpect {
            status { isOk() }
            jsonPath("$.target") { value("ALL") }
            jsonPath("$.failedCaches.length()") { value(0) }
        }
        val afterAllWarmup = sql.capture {
            assertThat(users.findActiveActor("admin")).isNotNull()
            assertThat(users.findByLogin("pm")).isNotNull()
            assertThat(users.listActive()).isNotEmpty()
        }
        assertThat(afterAllWarmup.statements).isEmpty()

        // 감사 로그(CORE/CACHE) DB 기록 및 GET /api/v1/admin/audit API 노출 확인
        val auditActions = jdbc.queryForList(
            "select action from core_audit_log where scope_module = ? and scope_id = ? order by occurred_at",
            String::class.java,
            CacheAdminService.SCOPE.module,
            CacheAdminService.SCOPE.id,
        )
        assertThat(auditActions).contains(
            CacheAdminService.ACTION_EVICT,
            CacheAdminService.ACTION_EVICT_ALL,
            CacheAdminService.ACTION_WARMUP,
            CacheAdminService.ACTION_WARMUP_ALL,
        )

        val adminAuditRes = mvc.get("/api/v1/admin/audit") { header("X-Demo-User", "admin") }
            .andExpect { status { isOk() } }
            .andReturn().response
        val cacheAuditItems = mapper.readTree(adminAuditRes.contentAsString)["items"]
            .filter { it["subjectRef"]["module"].asText() == "CORE" && it["subjectRef"]["entityType"].asText() == "CACHE" }
        assertThat(cacheAuditItems.map { it["action"].asText() }).contains(
            CacheAdminService.ACTION_EVICT,
            CacheAdminService.ACTION_EVICT_ALL,
            CacheAdminService.ACTION_WARMUP,
            CacheAdminService.ACTION_WARMUP_ALL,
        )
    }

    @Test
    fun `워밍업 DB 조회와 put 사이에 비활성화가 커밋되어도 옛 Actor가 남지 않고 즉시 401이다`() {
        val login = "race-deact-${UUID.randomUUID().toString().take(8)}"
        val created = users.create(login, "경합 비활성 대상", SystemRole.USER)
        val adminActor = users.findActiveActor("admin")!!

        // 워밍업의 DB 조회 직후, 첫 putIfCurrent 직전에 비활성화를 커밋시켜 경합을 결정적으로 재현한다.
        val fired = AtomicBoolean(false)
        val interceptingProvider = object : PlmCacheProvider by cacheProvider {
            override fun putIfCurrent(cacheName: String, key: String, value: Any, expectedGeneration: Long): Boolean {
                if (cacheName == PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN && fired.compareAndSet(false, true)) {
                    userAdmin.changeActive(adminActor, created.id, 0L, false)
                }
                return cacheProvider.putIfCurrent(cacheName, key, value, expectedGeneration)
            }
        }
        val storedCount = UserCacheWarmupContributor(coreUsers, interceptingProvider).warmup()
        assertThat(fired.get()).isTrue()
        assertThat(storedCount).isZero()

        mvc.get("/api/v1/me") { header("X-Demo-User", login) }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
        assertThat(users.listActive().map { it.login }).doesNotContain(login)
    }

    @Test
    fun `워밍업 DB 조회와 put 사이에 관리자 강등이 커밋되어도 옛 ADMIN Actor가 남지 않고 즉시 403이다`() {
        val login = "race-demote-${UUID.randomUUID().toString().take(8)}"
        val created = users.create(login, "경합 강등 대상", SystemRole.ADMIN)
        val adminActor = users.findActiveActor("admin")!!

        val fired = AtomicBoolean(false)
        val interceptingProvider = object : PlmCacheProvider by cacheProvider {
            override fun putIfCurrent(cacheName: String, key: String, value: Any, expectedGeneration: Long): Boolean {
                if (cacheName == PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN && fired.compareAndSet(false, true)) {
                    userAdmin.changeRole(adminActor, created.id, 0L, SystemRole.USER)
                }
                return cacheProvider.putIfCurrent(cacheName, key, value, expectedGeneration)
            }
        }
        val storedCount = UserCacheWarmupContributor(coreUsers, interceptingProvider).warmup()
        assertThat(fired.get()).isTrue()
        assertThat(storedCount).isZero()

        mvc.get("/api/v1/admin/cache/stats") { header("X-Demo-User", login) }.andExpect {
            status { isForbidden() }
            jsonPath("$.code") { value("FORBIDDEN") }
        }
        mvc.get("/api/v1/me") { header("X-Demo-User", login) }.andExpect {
            status { isOk() }
            jsonPath("$.systemRole") { value("USER") }
        }
    }

    @Test
    @Order(100)
    fun `동시 사용자 변경 20스레드와 조회 10스레드가 겹쳐도 커넥션 풀 교착이나 500 없이 완료된다`() {
        val suffix = UUID.randomUUID().toString().take(6)
        val writerCount = 20
        val readerCount = 10
        // 쓰기 스레드마다 독립 관리자·대상 쌍을 사용해 행 잠금 직렬화를 피하고
        // HikariCP 커넥션 풀(기본 10)과 Caffeine 캐시 키 경합을 최대화한다.
        val pairs = (0 until writerCount).map { idx ->
            val adminLogin = "stress-adm-$suffix-$idx"
            val targetLogin = "stress-usr-$suffix-$idx"
            users.create(adminLogin, "스트레스 관리자 $idx", SystemRole.ADMIN)
            val target = users.create(targetLogin, "스트레스 대상 $idx", SystemRole.USER)
            Triple(adminLogin, target.id, targetLogin)
        }
        val targetLogins = pairs.map { it.third }

        val startLatch = CountDownLatch(1)
        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        val completedWrites = AtomicInteger(0)
        val completedReads = AtomicInteger(0)
        val serverErrors = AtomicInteger(0)
        val unexpectedStatuses = AtomicInteger(0)

        val pool = Executors.newFixedThreadPool(writerCount + readerCount)
        val startedAt = System.nanoTime()
        try {
            val writerFutures = pairs.map { (adminLogin, targetId, _) ->
                pool.submit(
                    Callable {
                        startLatch.await(5, TimeUnit.SECONDS)
                        var version = 0L
                        var makeAdmin = true
                        while (System.nanoTime() < deadlineNanos) {
                            val role = if (makeAdmin) "ADMIN" else "USER"
                            val status = mvc.put("/api/v1/admin/users/$targetId/role") {
                                header("X-Demo-User", adminLogin)
                                header("If-Match", "\"$version\"")
                                contentType = MediaType.APPLICATION_JSON
                                content = """{"systemRole":"$role"}"""
                            }.andReturn().response.status
                            when {
                                status == 200 -> {
                                    version++
                                    makeAdmin = !makeAdmin
                                    completedWrites.incrementAndGet()
                                }
                                status >= 500 -> serverErrors.incrementAndGet()
                                else -> unexpectedStatuses.incrementAndGet()
                            }
                        }
                    },
                )
            }

            val readerFutures = (0 until readerCount).map { readerIdx ->
                pool.submit(
                    Callable {
                        startLatch.await(5, TimeUnit.SECONDS)
                        var cursor = readerIdx
                        while (System.nanoTime() < deadlineNanos) {
                            val login = targetLogins[cursor % targetLogins.size]
                            cursor++
                            val status = mvc.get("/api/v1/me") {
                                header("X-Demo-User", login)
                            }.andReturn().response.status
                            when {
                                status == 200 -> completedReads.incrementAndGet()
                                status >= 500 -> serverErrors.incrementAndGet()
                                else -> unexpectedStatuses.incrementAndGet()
                            }
                        }
                    },
                )
            }

            startLatch.countDown()
            (writerFutures + readerFutures).forEach { it.get(15, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }

        val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt)
        val stressTargetIds = pairs.map { it.second }
        jdbc.update(
            "delete from core_audit_log where subject_id in (${stressTargetIds.joinToString(",") { "?" }})",
            *stressTargetIds.toTypedArray(),
        )
        println(
            "CACHE_STRESS_RESULT elapsedMs=$elapsedMs writes=${completedWrites.get()} reads=${completedReads.get()} " +
                "serverErrors=${serverErrors.get()} unexpected=${unexpectedStatuses.get()}",
        )
        assertThat(serverErrors.get()).describedAs("HTTP 5xx count (elapsed=${elapsedMs}ms)").isZero()
        assertThat(unexpectedStatuses.get()).describedAs("unexpected non-200 count (elapsed=${elapsedMs}ms)").isZero()
        assertThat(completedWrites.get()).describedAs("completed writes (elapsed=${elapsedMs}ms)").isGreaterThan(0)
        assertThat(completedReads.get()).describedAs("completed reads (elapsed=${elapsedMs}ms)").isGreaterThan(0)
        assertThat(elapsedMs).describedAs("stress test must finish without 30s pool deadlock").isLessThan(15_000L)
    }

    @Test
    fun `쓰기 트랜잭션 내부 조회 후 롤백되어도 미커밋 사용자가 캐시에 남지 않고 401이다`() {
        val ghostLogin = "ghost-tx-${UUID.randomUUID().toString().take(8)}"
        val tx = TransactionTemplate(transactionManager)

        tx.executeWithoutResult { status ->
            users.create(ghostLogin, "미커밋 유령 사용자", SystemRole.ADMIN)
            // 쓰기 트랜잭션 내부 조회는 미커밋 행을 보되 캐시에는 적재하지 않아야 한다.
            assertThat(users.findActiveActor(ghostLogin)?.login).isEqualTo(ghostLogin)
            assertThat(users.findByLogin(ghostLogin)?.login).isEqualTo(ghostLogin)
            assertThat(users.listActive().map { it.login }).contains(ghostLogin)
            status.setRollbackOnly()
        }

        mvc.get("/api/v1/me") { header("X-Demo-User", ghostLogin) }.andExpect {
            status { isUnauthorized() }
            jsonPath("$.code") { value("UNAUTHENTICATED") }
        }
        assertThat(users.findActiveActor(ghostLogin)).isNull()
        assertThat(users.findByLogin(ghostLogin)).isNull()
        assertThat(users.listActive().map { it.login }).doesNotContain(ghostLogin)
    }

    @Test
    fun `워밍업 기여자가 예외를 던져도 서버 기동은 성공하고 나머지 기여자와 lazy loading이 정상 동작한다`() {
        SpringApplicationBuilder(CoreItApplication::class.java, FailingWarmupContributorConfig::class.java)
            .web(WebApplicationType.NONE)
            .profiles("test")
            .run(
                "--spring.flyway.locations=classpath:db/migration/core",
                "--plm.demo-mode.enabled=true",
                "--plm.demo-mode.seed=true",
                "--plm.cache.provider=caffeine",
                "--plm.cache.warmup-enabled=true",
                "--logging.level.root=WARN",
            ).use { ctx ->
                val runner = ctx.getBean(CacheWarmupRunner::class.java)
                val failed = runner.stateFor(PlmCacheNames.COMMON_CODE_BY_GROUP)
                assertThat(failed.status).isEqualTo(WarmupStatus.FAILED)
                assertThat(failed.lastWarmedAt).isNotNull()
                assertThat(failed.lastError).isEqualTo("IllegalStateException")

                // 정상 기여자는 실패의 영향을 받지 않고 성공한다.
                val userState = runner.stateFor(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN)
                assertThat(userState.status).isEqualTo(WarmupStatus.SUCCEEDED)
                assertThat(userState.loadedCount).isGreaterThanOrEqualTo(7)

                // lazy loading 정상 동작 확인
                val userService = ctx.getBean(UserService::class.java)
                assertThat(userService.findActiveActor("admin")?.isAdmin).isTrue()
            }
    }

    @Test
    fun `plm cache provider가 redis인데 Redis 빈이 없으면 조용히 폴백하지 않고 기동을 거부한다`() {
        assertThatThrownBy {
            SpringApplicationBuilder(CoreItApplication::class.java)
                .web(WebApplicationType.NONE)
                .profiles("test")
                .run(
                    "--spring.flyway.locations=classpath:db/migration/core",
                    "--plm.cache.provider=redis",
                    "--logging.level.root=WARN",
                ).close()
        }.isInstanceOf(IllegalStateException::class.java)
            .hasMessageContaining("plm.cache.provider=redis")
    }

    @Test
    fun `plm cache provider가 redis일 때 커스텀 Redis PlmCacheProvider 빈이 있으면 정상 기동한다`() {
        SpringApplicationBuilder(CoreItApplication::class.java, CustomRedisProviderConfig::class.java)
            .web(WebApplicationType.NONE)
            .profiles("test")
            .run(
                "--spring.flyway.locations=classpath:db/migration/core",
                "--plm.cache.provider=redis",
                "--plm.cache.warmup-enabled=false",
                "--logging.level.root=WARN",
            ).use { ctx ->
                val provider = ctx.getBean(PlmCacheProvider::class.java)
                assertThat(provider.providerName).isEqualTo("redis")
                assertThat(provider.enabled).isTrue()
            }
    }

    @Test
    fun `application yml 기본 설정은 caffeine과 warmup-enabled true이고 test 프로파일은 none이다`() {
        val mainYaml = javaClass.classLoader.getResource("application.yml")!!.readText()
        val testYaml = javaClass.classLoader.getResource("application-test.yml")!!.readText()
        assertThat(mainYaml)
            .contains("provider: \${PLM_CACHE_PROVIDER:caffeine}")
            .contains("warmup-enabled: \${PLM_CACHE_WARMUP_ENABLED:true}")
        assertThat(testYaml)
            .contains("provider: none")
            .contains("warmup-enabled: false")
    }

    class FailingWarmupContributorConfig {
        @Bean
        fun failingContributor(): CacheWarmupContributor = object : CacheWarmupContributor {
            override val cacheNames: Set<String> = setOf(PlmCacheNames.COMMON_CODE_BY_GROUP)
            override fun warmup(targetCacheName: String?): Int {
                throw IllegalStateException("simulated warmup error")
            }
        }
    }

    class CustomRedisProviderConfig {
        @Bean
        fun customRedisProvider(): PlmCacheProvider = object : PlmCacheProvider {
            override val providerName: String = "redis"
            override val enabled: Boolean = true
            override fun cacheNames(): List<String> = PlmCacheNames.ALL
            override fun <T : Any> getOrLoad(cacheName: String, key: String, loader: () -> T?): T? = loader()
            override fun put(cacheName: String, key: String, value: Any) = Unit
            override fun evict(cacheName: String, key: String) = Unit
            override fun evictAll(cacheName: String) = Unit
            override fun clearAll() = Unit
            override fun stats(): List<CacheSlotStats> = emptyList()
            override fun statsFor(cacheName: String): CacheSlotStats? = null
        }
    }
}
