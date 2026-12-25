package studio.plm.core.cache

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatCode
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.AbstractPlatformTransactionManager
import org.springframework.transaction.support.DefaultTransactionStatus
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.user.CoreUser
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import java.lang.reflect.Proxy

class AfterCommitCacheEvictorTest {

    private class RecordingTransactionManager : AbstractPlatformTransactionManager() {
        override fun doGetTransaction(): Any = Any()
        override fun doBegin(transaction: Any, definition: TransactionDefinition) = Unit
        override fun doCommit(status: DefaultTransactionStatus) = Unit
        override fun doRollback(status: DefaultTransactionStatus) = Unit
    }

    private fun newFixture(): Pair<CaffeineCacheProvider, AfterCommitCacheEvictor> {
        val provider = CaffeineCacheProvider(CacheProperties(provider = CacheProviderType.CAFFEINE))
        return provider to AfterCommitCacheEvictor(provider)
    }

    @Test
    fun `활성 트랜잭션에서는 커밋 전까지 캐시를 유지하고 커밋 직후에만 무효화한다`() {
        val (provider, evictor) = newFixture()
        val tx = TransactionTemplate(RecordingTransactionManager())
        provider.put(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "alice", "v1")
        provider.put(PlmCacheNames.USER_VIEW_BY_LOGIN, "alice", "view-v1")
        provider.put(PlmCacheNames.USER_LIST_ACTIVE, PlmCacheNames.SINGLETON_KEY, listOf("alice"))

        var loaderCallsInsideTx = 0
        tx.executeWithoutResult {
            evictor.evictUser("alice")
            // 커밋 전에는 캐시가 그대로 남아 있어야 한다.
            assertThat(provider.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "alice") { loaderCallsInsideTx++; "reloaded" })
                .isEqualTo("v1")
            assertThat(loaderCallsInsideTx).isZero()
        }

        // 커밋 직후에는 3개 슬롯이 모두 무효화된다.
        var reloadedActor = 0
        var reloadedView = 0
        var reloadedList = 0
        assertThat(provider.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "alice") { reloadedActor++; "v2" }).isEqualTo("v2")
        assertThat(provider.getOrLoad(PlmCacheNames.USER_VIEW_BY_LOGIN, "alice") { reloadedView++; "view-v2" }).isEqualTo("view-v2")
        assertThat(provider.getOrLoad(PlmCacheNames.USER_LIST_ACTIVE, PlmCacheNames.SINGLETON_KEY) { reloadedList++; listOf("alice", "bob") })
            .containsExactly("alice", "bob")
        assertThat(reloadedActor).isEqualTo(1)
        assertThat(reloadedView).isEqualTo(1)
        assertThat(reloadedList).isEqualTo(1)
    }

    @Test
    fun `예외 롤백 또는 rollbackOnly 시 캐시를 무효화하지 않는다`() {
        val (provider, evictor) = newFixture()
        val tx = TransactionTemplate(RecordingTransactionManager())
        provider.put(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "bob", "cached-bob")
        provider.put(PlmCacheNames.USER_LIST_ACTIVE, PlmCacheNames.SINGLETON_KEY, listOf("bob"))

        assertThatThrownBy {
            tx.executeWithoutResult {
                evictor.evictUser("bob")
                throw IllegalStateException("simulated failure")
            }
        }.isInstanceOf(IllegalStateException::class.java)

        var loaderCalls = 0
        assertThat(provider.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "bob") { loaderCalls++; "fresh" }).isEqualTo("cached-bob")
        assertThat(provider.getOrLoad(PlmCacheNames.USER_LIST_ACTIVE, PlmCacheNames.SINGLETON_KEY) { loaderCalls++; emptyList<String>() })
            .containsExactly("bob")
        assertThat(loaderCalls).isZero()

        // setRollbackOnly() 롤백도 캐시를 훼손하지 않는다.
        tx.executeWithoutResult { status ->
            evictor.evict(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "bob")
            evictor.evictAll(PlmCacheNames.USER_LIST_ACTIVE)
            status.setRollbackOnly()
        }

        assertThat(provider.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "bob") { loaderCalls++; "fresh" }).isEqualTo("cached-bob")
        assertThat(loaderCalls).isZero()
    }

    @Test
    fun `트랜잭션 밖에서는 즉시 무효화한다`() {
        val (provider, evictor) = newFixture()
        provider.put(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "carol", "v1")
        provider.put(PlmCacheNames.USER_VIEW_BY_LOGIN, "carol", "view-v1")

        evictor.evict(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "carol")
        var actorReloads = 0
        assertThat(provider.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "carol") { actorReloads++; "v2" }).isEqualTo("v2")
        assertThat(actorReloads).isEqualTo(1)

        evictor.clearAll()
        var viewReloads = 0
        assertThat(provider.getOrLoad(PlmCacheNames.USER_VIEW_BY_LOGIN, "carol") { viewReloads++; "view-v2" }).isEqualTo("view-v2")
        assertThat(viewReloads).isEqualTo(1)
    }

    @Test
    fun `커밋 후 캐시 무효화 예외가 발생해도 이미 커밋된 호출자에게 전파하지 않는다`() {
        val failingProvider = object : PlmCacheProvider {
            override val providerName = "failing"
            override val enabled = true
            override fun cacheNames() = PlmCacheNames.ALL
            override fun <T : Any> getOrLoad(cacheName: String, key: String, loader: () -> T?): T? = loader()
            override fun put(cacheName: String, key: String, value: Any) = Unit
            override fun evict(cacheName: String, key: String) = throw RuntimeException("cache down")
            override fun evictAll(cacheName: String) = throw RuntimeException("cache down")
            override fun clearAll() = throw RuntimeException("cache down")
            override fun stats() = emptyList<CacheSlotStats>()
            override fun statsFor(cacheName: String) = null
        }
        val evictor = AfterCommitCacheEvictor(failingProvider)
        val tx = TransactionTemplate(RecordingTransactionManager())

        assertThatCode {
            tx.executeWithoutResult {
                evictor.evictUser("dave")
            }
        }.doesNotThrowAnyException()
    }

    @Test
    fun `evictUser는 USER_LIST_ACTIVE를 키 단위로 무효화하고 무효화 세대를 증가시킨다`() {
        val calls = mutableListOf<String>()
        val real = CaffeineCacheProvider(CacheProperties(provider = CacheProviderType.CAFFEINE))
        val spy = object : PlmCacheProvider by real {
            override fun evict(cacheName: String, key: String) {
                calls += "evict:$cacheName:$key"
                real.evict(cacheName, key)
            }

            override fun evictAll(cacheName: String) {
                calls += "evictAll:$cacheName"
                real.evictAll(cacheName)
            }
        }
        val beforeGen = real.evictionGeneration(PlmCacheNames.USER_LIST_ACTIVE)
        AfterCommitCacheEvictor(spy).evictUser("alice")

        assertThat(calls).containsExactly(
            "evict:${PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN}:alice",
            "evict:${PlmCacheNames.USER_VIEW_BY_LOGIN}:alice",
            "evict:${PlmCacheNames.USER_LIST_ACTIVE}:${PlmCacheNames.SINGLETON_KEY}",
        )
        assertThat(real.evictionGeneration(PlmCacheNames.USER_LIST_ACTIVE)).isEqualTo(beforeGen + 1L)
    }

    @Test
    fun `DB가 악센트 별칭으로 다른 login 행을 돌려줘도 정확히 일치하지 않으면 반환하거나 캐싱하지 않는다`() {
        val (provider, evictor) = newFixture()
        val adminEntity = CoreUser("admin", "관리자", SystemRole.ADMIN, active = true)
        val aliasRepo = Proxy.newProxyInstance(
            CoreUserRepository::class.java.classLoader,
            arrayOf(CoreUserRepository::class.java),
        ) { _, method, _ ->
            if (method.name == "findByLogin") adminEntity else throw UnsupportedOperationException(method.name)
        } as CoreUserRepository

        val service = UserService(aliasRepo, provider, evictor)
        // MySQL utf8mb4_0900_ai_ci가 'admín' 조회에 'admin' 행을 반환하는 상황을 모사한다.
        assertThat(service.findActiveActor("admín")).isNull()
        assertThat(service.findByLogin("admín")).isNull()
        assertThat(provider.statsFor(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN)!!.estimatedSize).isZero()
        assertThat(provider.statsFor(PlmCacheNames.USER_VIEW_BY_LOGIN)!!.estimatedSize).isZero()

        // 정확한 login은 정상 반환 및 캐싱된다.
        assertThat(service.findActiveActor("admin")?.login).isEqualTo("admin")
        assertThat(provider.statsFor(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN)!!.estimatedSize).isEqualTo(1L)
    }

    @Test
    fun `getOrLoad는 loader 실행 중 동시 evict가 발생하면 stale 값을 캐시에 적재하지 않는다`() {
        val (provider, _) = newFixture()
        val loaded = provider.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "alice") {
            // loader(DB I/O)가 캐시 잠금 밖에서 실행되는 동안 동시 무효화가 발생해도 교착 없이 세대가 올라간다.
            provider.evict(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "alice")
            "stale-v1"
        }
        assertThat(loaded).isEqualTo("stale-v1")
        // 세대가 달라졌으므로 stale-v1은 캐시에 저장되지 않았고, 다음 조회가 최신 값을 로드한다.
        var reloads = 0
        val fresh = provider.getOrLoad(PlmCacheNames.ACTIVE_ACTOR_BY_LOGIN, "alice") {
            reloads++
            "fresh-v2"
        }
        assertThat(fresh).isEqualTo("fresh-v2")
        assertThat(reloads).isEqualTo(1)
    }
}
