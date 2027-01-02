package studio.plm.it.pdm

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.PdmRefs

/** 감사 기록의 전후 문구만 보고 무엇이 바뀌었는지 알 수 있는지 확인한다. */
@PdmIntegrationTest
class PdmAuditTextHttpTest(
    @Autowired private val revisions: RevisionService,
    @Autowired private val transactions: PlatformTransactionManager,
) : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `품목 수정은 설명의 전후 값을 남긴다`() {
        val part = part("P-1")
        fun put(description: String?) =
            write(scope, "PUT", "/parts/${part.id}", mapOf("name" to "모터", "unit" to "EA", "description" to description))

        put("방수")
        assertThat(states("PART_UPDATED", part.id)).isEqualTo("name=품목,unit=EA,description=-" to "name=모터,unit=EA,description=방수")
        put(null)
        assertThat(states("PART_UPDATED", part.id)).isEqualTo("name=모터,unit=EA,description=방수" to "name=모터,unit=EA,description=-")
    }

    @Test
    fun `긴 설명은 뒤쪽만 바뀌어도 바뀐 곳이 보이고 감사 열을 넘지 않는다`() {
        val part = part("P-1")
        val name = "이".repeat(200)
        fun put(description: String) =
            write(scope, "PUT", "/parts/${part.id}", mapOf("name" to name, "unit" to "U".repeat(16), "description" to description))

        put("가".repeat(1990) + "옛값")
        states("PART_UPDATED", part.id)
        put("가".repeat(1990) + "새값")
        val (before, after) = states("PART_UPDATED", part.id)
        assertThat(before).startsWith("name=$name,").endsWith("가옛값").hasSizeLessThanOrEqualTo(1000)
        assertThat(after).startsWith("name=$name,").endsWith("가새값").hasSizeLessThanOrEqualTo(1000)

        put("😀".repeat(1000))
        states("PART_UPDATED", part.id)
        put("나" + "😀".repeat(999))
        states("PART_UPDATED", part.id).toList().forEach {
            assertThat(it).endsWith("😀…").hasSizeLessThanOrEqualTo(1000)
        }
    }

    @Test
    fun `ECO 저장은 제목과 사유, 대상의 전후 값을 남긴다`() {
        val a = part("P-A")
        val b = part("P-B")
        val doc = document("D-1")
        val eco = write(scope, "POST", "/ecos", mapOf("number" to "ECO-1", "title" to "하우징"), status = 201).id
        fun put(title: String, reason: String?, vararg items: Map<String, Any?>) =
            write(scope, "PUT", "/ecos/$eco", mapOf("title" to title, "reason" to reason, "items" to items.toList()))

        put("하우징", "강도 부족", a.target("PART"))
        assertThat(states("PDM_ECO_PUT", eco))
            .isEqualTo("title=하우징,reason=-,items=0" to "title=하우징,reason=강도 부족,items=1: PART:P-A(A.1)")

        // 제목과 대상 수가 같아도 다른 대상으로 바꾼 것이 보인다.
        put("하우징", "강도 부족", b.target("PART"))
        assertThat(states("PDM_ECO_PUT", eco)).isEqualTo(
            "title=하우징,reason=강도 부족,items=1: PART:P-A(A.1)" to "title=하우징,reason=강도 부족,items=1: PART:P-B(A.1)",
        )

        release(doc)
        val next = write(scope, "POST", "/documents/${doc.id}/revisions", mapOf("change" to "NEW_REVISION"), status = 201)
        put("하우징 2차", "원가", next.target("DOCUMENT") + ("fromRevisionId" to doc["latestRevisionId"].asText()))
        assertThat(states("PDM_ECO_PUT", eco)).isEqualTo(
            "title=하우징,reason=강도 부족,items=1: PART:P-B(A.1)" to "title=하우징 2차,reason=원가,items=1: DOCUMENT:D-1(A.1->B.1)",
        )
    }

    @Test
    fun `ECR 저장은 제목과 사유, 대상의 전후 값을 남긴다`() {
        val a = part("P-A").also(::release)
        val b = part("P-B").also(::release)
        val ecr = write(scope, "POST", "/ecrs", mapOf("number" to "ECR-1", "title" to "요청", "reason" to "강도"), status = 201).id
        fun put(title: String, reason: String, vararg items: JsonNode) = write(
            scope, "PUT", "/ecrs/$ecr",
            mapOf("title" to title, "reason" to reason, "items" to items.map {
                mapOf("entityType" to "PART", "entityId" to it.id, "revisionId" to it["latestRevisionId"].asText())
            }),
        )

        put("요청", "강도", a)
        assertThat(states("PDM_ECR_PUT", ecr)).isEqualTo("title=요청,reason=강도,items=0" to "title=요청,reason=강도,items=1: PART:P-A(A.1)")
        put("요청", "강도", b)
        assertThat(states("PDM_ECR_PUT", ecr))
            .isEqualTo("title=요청,reason=강도,items=1: PART:P-A(A.1)" to "title=요청,reason=강도,items=1: PART:P-B(A.1)")
        put("새 요청", "원가", b, a)
        assertThat(states("PDM_ECR_PUT", ecr))
            .isEqualTo("title=요청,reason=강도,items=1: PART:P-B(A.1)" to "title=새 요청,reason=원가,items=2: PART:P-A(A.1), PART:P-B(A.1)")
    }

    @Test
    fun `대상이 많으면 바뀐 대상부터 적고 나머지는 건수로 줄인다`() {
        val parts = (10..40).map { part("P-$it-" + "X".repeat(50)) }
        val eco = write(scope, "POST", "/ecos", mapOf("number" to "ECO-1", "title" to "제목"), status = 201).id
        val title = "제".repeat(255)
        fun put(items: List<JsonNode>, reason: String) =
            write(scope, "PUT", "/ecos/$eco", mapOf("title" to title, "reason" to reason, "items" to items.map { it.target("PART") }))

        put(parts.dropLast(1), "사".repeat(999) + "가")
        states("PDM_ECO_PUT", eco)
        put(parts.dropLast(2) + listOf(parts.last()), "사".repeat(999) + "나")
        val (before, after) = states("PDM_ECO_PUT", eco)
        listOf(Triple(before, "P-39-", "사가,"), Triple(after, "P-40-", "사나,")).forEach { (text, changed, reason) ->
            assertThat(text).startsWith("title=$title,reason=").contains(reason, "items=30: PART:$changed").hasSizeLessThanOrEqualTo(1000)
            val rest = Regex(" 외 (\\d+)건$").find(text)!!.groupValues[1].toInt()
            assertThat(Regex("PART:P-").findAll(text).count() + rest).isEqualTo(30)
        }
    }

    @Test
    fun `역할이 그대로인 멤버 저장은 버전만 올리고 감사를 남기지 않는다`() {
        val member = uid(scope.viewer)
        fun records() = get(scope, "/audit")["items"].filter { it["action"].asText() == "PDM_MEMBER_PUT" && it["subjectRef"]["entityId"].asText() == member }
        assertThat(records()).hasSize(1)

        write(scope, "PUT", "/members/$member", mapOf("role" to "VIEWER"), scope.manager)
        assertThat(records()).hasSize(1)

        write(scope, "PUT", "/members/$member", mapOf("role" to "EDITOR"), scope.manager)
        assertThat(records().map { it["beforeState"].textValue() to it["afterState"].textValue() })
            .containsExactlyInAnyOrder(null to "VIEWER", "VIEWER" to "EDITOR")
    }

    private val seen = mutableSetOf<String>()

    /** 앞선 호출 뒤에 새로 남은 기록 한 건의 전후 문구. 테스트 시계가 멈춰 있어 시각으로는 순서를 알 수 없다. */
    private fun states(action: String, subjectId: String): Pair<String, String> =
        get(scope, "/audit")["items"]
            .single { it["action"].asText() == action && it["subjectRef"]["entityId"].asText() == subjectId && it.id !in seen }
            .also { seen += it.id }
            .let { it["beforeState"].asText() to it["afterState"].asText() }

    private fun part(number: String) =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to "품목", "unit" to "EA"), status = 201)

    private fun document(number: String) =
        write(scope, "POST", "/documents", mapOf("number" to number, "title" to "문서"), status = 201)

    private val JsonNode.id get() = this["id"].asText()

    private fun JsonNode.target(type: String): Map<String, Any?> =
        mapOf("entityType" to type, "entityId" to id, "toRevisionId" to this["latestRevisionId"].asText())

    private fun release(created: JsonNode) {
        val actor = users.findActiveActor(scope.editor)!!
        TransactionTemplate(transactions).executeWithoutResult {
            listOf(LifecycleState.IN_REVIEW, LifecycleState.RELEASED).forEach {
                revisions.transition(created["latestRevisionId"].asText(), it, PdmRefs.scope(scope.id), actor)
            }
        }
    }
}
