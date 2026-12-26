package studio.plm.it.code

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.TestPropertySource
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.cache.CacheWarmupRunner
import studio.plm.core.cache.PlmCacheNames.COMMON_CODE_BY_GROUP
import studio.plm.core.cache.PlmCacheProvider
import studio.plm.core.cache.WarmupStatus
import studio.plm.core.code.CodeCacheWarmupContributor
import studio.plm.core.code.CommonCodeService
import studio.plm.core.code.CoreCodeGroup
import studio.plm.core.code.CoreCodeGroupRepository
import studio.plm.core.code.CoreCodeItem
import studio.plm.core.code.CoreCodeItemRepository
import studio.plm.core.code.ItemInput
import studio.plm.core.user.SystemRole
import studio.plm.it.core.CoreIntegrationTest
import studio.plm.it.pdm.PdmFixture
import java.util.UUID

@CoreIntegrationTest
@TestPropertySource(properties = ["plm.demo-mode.enabled=true", "plm.cache.provider=caffeine", "plm.cache.warmup-enabled=true"])
class CommonCodeHttpTest(
    @Autowired private val codes: CommonCodeService,
    @Autowired private val groups: CoreCodeGroupRepository,
    @Autowired private val items: CoreCodeItemRepository,
    @Autowired private val cache: PlmCacheProvider,
    @Autowired private val runner: CacheWarmupRunner,
    @Autowired private val tx: TransactionTemplate,
    @Autowired private val jdbc: JdbcTemplate,
) : PdmFixture() {
    private val base = "/admin/code-groups"
    private val key = "G-${UUID.randomUUID()}".uppercase()
    private val path = "$base/$key"
    private val names = mapOf("nameKo" to "분류", "nameEn" to "Category")
    private lateinit var admin: String
    private lateinit var user: String

    @BeforeEach
    fun setup() {
        admin = login(SystemRole.ADMIN)
        user = login()
    }

    private fun create() = call("POST", base, admin, body = names + ("code" to key.lowercase())).expect(201)
    private fun add(code: String, sort: Int) =
        call("POST", "$path/items", admin, body = names + mapOf("code" to code, "sortOrder" to sort))
    private fun active() = call("GET", "/codes/$key", user).expect(200)["items"].map { it["code"].asText() }

    @Test
    fun `그룹과 항목은 각각 SELECT 없이 INSERT 한 건만 실행한다`() {
        val group = CoreCodeGroup(key, "그룹", "Group")
        val item = CoreCodeItem(key, "A", "항목", "Item", 1)
        listOf(sql.capture { groups.saveAndFlush(group) }, sql.capture { items.saveAndFlush(item) }).forEach {
            assertThat(it.statements).hasSize(1)
            assertThat(it.insertCount).isOne()
            assertThat(it.selectCount).isZero()
        }
        assertThat(group.version).isEqualTo(0L)
        assertThat(item.version).isEqualTo(0L)
    }

    @Test
    fun `관리자 권한과 인증을 확인하고 시스템 잠금 해제와 비활성화를 차단한다`() {
        call("GET", "/codes/DOC_TYPE", null).expect(401)
        call("GET", "/codes/unknown", user).expect(404)
        val all = call("GET", base, admin).expect(200)["items"]
        assertThat(all.filter { it["systemLocked"].asBoolean() }.map { it["code"].asText() })
            .contains("PART_CATEGORY", "DOC_TYPE", "UNIT_OF_MEASURE", "CHANGE_REASON")
        for (url in listOf(base, "$path/items")) {
            for ((actor, status) in listOf(null to 401, user to 403)) {
                call("GET", url, actor).expect(status)
                call("POST", url, actor, body = names + ("code" to key)).expect(status)
                call("PUT", "$url/$key", actor, 0, names).expect(status)
            }
        }
        for (field in listOf("active", "systemLocked")) {
            call("PUT", "$base/DOC_TYPE", admin, 0, names + (field to false)).expect(409, "INVALID_TRANSITION")
        }
        call("GET", "/codes/doc_type", user).expect(200)
    }

    @Test
    fun `그룹과 항목의 버전과 중복을 검사하고 비활성은 일반 조회에서 제외하며 성공만 감사한다`() {
        assertThat(create()["code"].asText()).isEqualTo(key)
        call("POST", base, admin, body = names + ("code" to key)).expect(409, "DUPLICATE")
        val id = add("b", 1).expect(201)["id"].asText()
        val item = "$path/items/$id"
        add("A", 1).expect(201)
        add("C", 0).expect(201)
        add("B", 4).expect(409, "DUPLICATE")
        assertThat(active()).containsExactly("C", "A", "B")
        for (url in listOf(path, item)) {
            call("PUT", url, admin, null, names).expect(400, "INVALID_INPUT")
            call("PUT", url, admin, 1, names).expect(409, "STALE_VERSION")
        }
        call("PUT", "$base/DOC_TYPE/items/$id", admin, 0, names).expect(404)
        call("PUT", item, admin, 0, names + ("code" to "A")).expect(409, "DUPLICATE")
        val edit = names + mapOf("sortOrder" to -1, "extraJson" to """{"unit":"EA"}""", "nameEn" to "Updated")
        val updated = call("PUT", item, admin, 0, edit).expect(200)
        assertThat(updated["version"].asLong()).isOne()
        assertThat(updated["nameEn"].asText()).isEqualTo("Updated")
        assertThat(active()).containsExactly("B", "C", "A")
        call("PUT", item, admin, 1, edit + ("active" to false)).expect(200)
        assertThat(active()).containsExactly("C", "A")
        assertThat(call("GET", "$path/items", admin).expect(200)["items"].first()["active"].asBoolean()).isFalse()
        call("PUT", path, admin, 0, names + ("description" to "변경")).expect(200)
        call("PUT", path, admin, 1, names + ("active" to false)).expect(200)
        call("GET", "/codes/$key", user).expect(404)
        call("PUT", path, admin, 2, names + ("active" to true)).expect(200)
        call("PUT", item, admin, 2, edit + ("active" to true)).expect(200)
        assertThat(active()).containsExactly("B", "C", "A")
        val audit = call("GET", "/admin/audit", admin).expect(200)["items"].filter { it["actorId"].asText() == uid(admin) }
        assertThat(audit.map { it["action"].asText() }).containsExactlyInAnyOrder(
            "CODE_GROUP_CREATED", "CODE_GROUP_UPDATED", "CODE_GROUP_DEACTIVATED", "CODE_GROUP_REACTIVATED",
            "CODE_ITEM_CREATED", "CODE_ITEM_CREATED", "CODE_ITEM_CREATED", "CODE_ITEM_UPDATED", "CODE_ITEM_DEACTIVATED", "CODE_ITEM_REACTIVATED",
        )
        assertThat(jdbc.queryForObject(
            "select count(*) from core_audit_log where scope_module='CORE' and scope_id='CODE' and actor_id=?",
            Int::class.java, uid(admin),
        )).isEqualTo(audit.size)
    }

    @Test
    fun `필수 이름과 코드 형식 및 잘못된 활성값 순서 JSON을 거절한다`() {
        create()
        val body = names + ("code" to "VALID")
        listOf("code" to "bad/code", "nameEn" to " ", "nameKo" to "가".repeat(121), "active" to 0,
            "sortOrder" to 1.5, "extraJson" to "{} extra").forEach {
            call("POST", "$path/items", admin, body = body + it).expect(400, "INVALID_INPUT")
        }
        assertThat(active()).isEmpty()
    }

    @Test
    fun `기동 워밍업과 두 번째 조회는 SQL 0건이고 커밋한 키만 비워진다`() {
        assertThat(cache.providerName).isEqualTo("caffeine")
        assertThat(runner.stateFor(COMMON_CODE_BY_GROUP).status).isEqualTo(WarmupStatus.SUCCEEDED)
        assertThat(sql.capture { codes.activeItems("  doc_type ") }.statements).isEmpty()
        create()
        assertThat(sql.capture { active() }.selectCount).isPositive()
        assertThat(sql.capture { active() }.statements).isEmpty()
        add("A", 1).expect(201)
        assertThat(sql.capture { codes.activeItems("DOC_TYPE") }.statements).isEmpty()
        assertThat(sql.capture { assertThat(active()).containsExactly("A") }.selectCount).isPositive()
        assertThat(sql.capture { codes.activeItems(key.lowercase()) }.statements).isEmpty()
    }

    @Test
    fun `쓰기 트랜잭션은 캐시를 우회하고 롤백은 기존 값과 세대를 유지한다`() {
        create()
        val actor = users.findActiveActor(admin)!!
        val generation = cache.evictionGeneration(COMMON_CODE_BY_GROUP)
        tx.executeWithoutResult { status ->
            codes.createItem(actor, key, ItemInput("A", "항목", "Item", 1, null, true))
            assertThat(codes.activeItems(key)).hasSize(1)
            assertThat(cache.evictionGeneration(COMMON_CODE_BY_GROUP)).isEqualTo(generation)
            status.setRollbackOnly()
        }
        assertThat(cache.evictionGeneration(COMMON_CODE_BY_GROUP)).isEqualTo(generation)
        assertThat(sql.capture { assertThat(codes.activeItems(key)).isEmpty() }.selectCount).isPositive()
        tx.executeWithoutResult {
            codes.createItem(actor, key, ItemInput("B", "항목", "Item", 1, null, true))
            assertThat(codes.activeItems(key).single().code).isEqualTo("B")
            assertThat(cache.evictionGeneration(COMMON_CODE_BY_GROUP)).isEqualTo(generation)
        }
        assertThat(cache.evictionGeneration(COMMON_CODE_BY_GROUP)).isGreaterThan(generation)
        assertThat(active()).containsExactly("B")
    }

    @Test
    fun `워밍업 조회와 적재 사이에 커밋하면 이전 스냅샷을 적재하지 않는다`() {
        create()
        val racing = object : PlmCacheProvider by cache {
            override fun putIfCurrent(cacheName: String, key: String, value: Any, expectedGeneration: Long): Boolean {
                if (key == this@CommonCodeHttpTest.key) add("NEW", 1).expect(201)
                return cache.putIfCurrent(cacheName, key, value, expectedGeneration)
            }
        }
        CodeCacheWarmupContributor(groups, items, racing).warmup()
        assertThat(active()).containsExactly("NEW")
    }
}
