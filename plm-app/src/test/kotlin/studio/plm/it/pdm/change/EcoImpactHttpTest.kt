package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.bom.BomTreeDepthFixture
import studio.plm.pdm.api.PdmBomImpactSource
import studio.plm.pdm.api.ReleaseItem
import java.util.UUID

/** ECO 대상별 영향 조회의 HTTP 계약. 품목·BOM·문서를 실제 API로 만들고 발행한다. */
@PdmIntegrationTest
class EcoImpactHttpTest : BomTreeDepthFixture() {
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var impacts: PdmBomImpactSource

    /** A를 쓰는 B, B를 쓰는 C와 D. 모두 발행했다. */
    private inner class Shared {
        val a = part("A")
        val b = part("B")
        val c = part("C")
        val d = part("D")
        val bomB = bom(b, line(a))
        val bomC = bom(c, line(b, bomB))
        val bomD = bom(d, line(b, bomB))

        init {
            release(listOf(a, b, c, d).map { "PART" to it } + listOf(bomB, bomC, bomD).map { "BOM" to it })
        }

        /** A의 새 개정을 담은 ECO. */
        val eco = eco(item("PART", revise("PART", a), from = a))
    }

    @Test
    fun `변경 전 품목 개정을 쓰는 발행된 상위 경로를 직속부터 최상위까지 모두 보여 준다`() {
        val shared = Shared()

        val response = get(scope, "/ecos/${shared.eco}/impact")
        assertThat(response["scopeVersion"].asLong()).isEqualTo(scope.version)
        val impact = response["item"]
        assertThat(impact["ecoId"].asText()).isEqualTo(shared.eco)
        assertThat(impact["partial"].asBoolean()).isFalse()
        val item = impact["items"].single()
        assertThat(item["status"].asText()).isEqualTo("CALCULATED")
        assertThat(item["target"]).isEqualTo(get(scope, "/ecos/${shared.eco}")["item"]["items"].single())
        assertThat(paths(item)).containsExactly(listOf("B", "C"), listOf("B", "D"))
        assertThat(item["usedIn"].flatMap { it["steps"] }.map { it["state"].asText() }).containsOnly("RELEASED")
        assertThat(item["lineChanges"].isNull).isTrue()
    }

    @Test
    fun `작성 중이거나 결재 중인 상위와 과거 발행 개정은 나오지 않는다`() {
        val shared = Shared()
        fun paths() = paths(impact(shared.eco)["items"].single())

        // C의 새 개정은 작성 중, B를 쓰는 E는 결재 중이다.
        val draftC = revise("BOM", shared.bomC, root = shared.c)
        val e = part("E")
        val bomE = bom(e, line(shared.b, shared.bomB))
        submit(eco(item("PART", e), item("BOM", bomE)))
        assertThat(paths()).containsExactly(listOf("B", "C"), listOf("B", "D"))

        // C의 새 개정이 B를 빼고 발행되면 과거 발행본의 경로는 사라진다.
        val f = part("F")
        val emptied = write(
            scope, "PUT", "/boms/${draftC.id}", mapOf("rootPartRevisionId" to shared.c.revisionId, "lines" to listOf(line(f))), scope.editor,
        )
        release(listOf("PART" to f, "BOM" to emptied), mapOf(emptied.id to shared.bomC))
        assertThat(paths()).containsExactly(listOf("B", "D"))

        // B의 새 개정이 발행되면, D로 가는 경로는 D가 아직 고정한 과거 발행된 B를 지난다. 새 B는 아직 아무도 쓰지 않는다.
        val secondB = revise("BOM", shared.bomB, root = shared.b)
        release(listOf("BOM" to secondB), mapOf(shared.bomB.id to shared.bomB))
        assertThat(paths()).containsExactlyInAnyOrder(listOf("B"), listOf("B", "D"))

        // B의 그다음 개정이 A를 빼도, D는 과거 발행된 B로 아직 A를 쓰고 있다. 아무도 고정하지 않은 두 번째 B는 나오지 않는다.
        val thirdB = revise("BOM", secondB, root = shared.b)
        write(scope, "PUT", "/boms/${thirdB.id}", mapOf("rootPartRevisionId" to shared.b.revisionId, "lines" to listOf(line(f))), scope.editor)
        release(listOf("BOM" to thirdB), mapOf(secondB.id to secondB))
        val item = impact(shared.eco)["items"].single()
        assertThat(item["status"].asText()).isEqualTo("CALCULATED")
        assertThat(paths(item)).containsExactly(listOf("B", "D"))
        assertThat(item["usedIn"].single()["steps"].map { it["bomRevisionId"].asText() }).containsExactly(shared.bomB.revisionId, shared.bomD.revisionId)
        assertThat(superseded(item)).containsExactly(shared.bomB.revisionId)
    }

    @Test
    fun `이전 개정을 고정한 상위는 그 개정을 거쳐 나오고 최신이 아닌 단계를 구분한다`() {
        val shared = Shared()
        fun current() = impact(shared.eco)["items"].single()
        assertThat(superseded(current())).isEmpty()

        // B의 2번 개정이 발행되고 C만 2번으로 갱신한다. D는 1번을 고정한 채 남고, E는 그 D를 거쳐 쓴다.
        val e = part("E")
        val bomE = bom(e, line(shared.d, shared.bomD))
        release(listOf("PART" to e, "BOM" to bomE))
        val secondB = revise("BOM", shared.bomB, root = shared.b)
        release(listOf("BOM" to secondB), mapOf(shared.bomB.id to shared.bomB))
        val secondC = repin(shared.bomC, shared.c, line(shared.b, secondB))

        val item = current()
        assertThat(item["status"].asText()).isEqualTo("CALCULATED")
        assertThat(revisionPaths(item)).containsExactlyInAnyOrder(
            listOf(secondB, secondC).map { it.revisionId },
            listOf(shared.bomB, shared.bomD, bomE).map { it.revisionId },
        )
        assertThat(superseded(item)).containsExactly(shared.bomB.revisionId)
        // 맨 위는 언제나 최신 발행본이다. C의 과거 발행 개정은 1번을 고정했어도 나오지 않는다.
        assertThat(revisionPaths(item).map { it.last() }).doesNotContain(shared.bomC.revisionId).doesNotContainAnyElementsOf(superseded(item))

        // D를 2번으로 갱신해도 E가 D의 이전 개정을 고정하는 동안은 두 단계 모두 이전 개정으로 남는다.
        val secondD = repin(shared.bomD, shared.d, line(shared.b, secondB))
        assertThat(revisionPaths(current())).containsExactlyInAnyOrder(
            listOf(secondB, secondC).map { it.revisionId },
            listOf(secondB, secondD).map { it.revisionId },
            listOf(shared.bomB, shared.bomD, bomE).map { it.revisionId },
        )
        assertThat(superseded(current())).containsExactlyInAnyOrder(shared.bomB.revisionId, shared.bomD.revisionId)

        // E까지 갱신하면 이전 개정을 거치는 경로가 사라진다.
        val secondE = repin(bomE, e, line(shared.d, secondD))
        assertThat(revisionPaths(current())).containsExactlyInAnyOrder(
            listOf(secondB, secondC).map { it.revisionId },
            listOf(secondB, secondD, secondE).map { it.revisionId },
        )
        assertThat(superseded(current())).isEmpty()
    }

    @Test
    fun `이전 개정을 거치는 단과 상위가 늘어도 질의 수가 늘지 않는다`() {
        fun queriesAt(depth: Int, parents: Int): Int {
            scope = newScope()
            val leaf = part("L")
            val roots = List(depth) { part("T-${10 + it}") }
            val boms = mutableListOf<JsonNode>()
            roots.forEach { root -> boms.add(bom(root, line(if (boms.isEmpty()) leaf else roots[boms.size - 1], boms.lastOrNull()))) }
            val tops = List(parents) { part("U-${10 + it}") }
            val topBoms = tops.map { bom(it, line(roots.last(), boms.last())) }
            release((roots + tops + listOf(leaf)).map { "PART" to it } + (boms + topBoms).map { "BOM" to it })
            // 아래 단의 새 개정이 모두 비어 있어, 맨 위의 상위들이 고정한 이전 개정만 L로 이어진다.
            boms.forEachIndexed { index, bom -> repin(bom, roots[index]) }
            val eco = eco(item("PART", revise("PART", leaf), from = leaf))

            lateinit var item: JsonNode
            val captured = sql.capture { item = impact(eco)["items"].single() }
            val older = boms.map { it.revisionId }
            assertThat(revisionPaths(item)).containsExactlyInAnyOrderElementsOf(topBoms.map { older + it.revisionId })
            assertThat(superseded(item)).isEqualTo(older)
            return captured.statements.size
        }

        assertThat(setOf(queriesAt(depth = 2, parents = 1), queriesAt(depth = 12, parents = 1), queriesAt(depth = 2, parents = 10))).hasSize(1)
    }

    @Test
    fun `같은 품목의 다른 개정, 다른 범위, MBOM은 나오지 않는다`() {
        val shared = Shared()
        val mine = scope
        val second = get(scope, "/parts/${shared.a.id}")["item"]
        release(listOf("PART" to second), mapOf(shared.a.id to shared.a))
        val g = part("G")
        val bomG = bom(g, line(second))
        release(listOf("PART" to g, "BOM" to bomG))

        assertThat(paths(impact(shared.eco)["items"].single())).containsExactly(listOf("B", "C"), listOf("B", "D"))
        val third = eco(item("PART", revise("PART", second), from = second))
        assertThat(paths(impact(third)["items"].single())).containsExactly(listOf("G"))

        // 다른 범위에 같은 번호의 구조를 만들어도 섞이지 않는다.
        scope = newScope()
        val other = Shared()
        assertThat(impact(other.eco)["items"].single()["usedIn"].flatMap { it["steps"] }.map { it["bomId"].asText() }.toSet())
            .containsExactlyInAnyOrder(other.bomB.id, other.bomC.id, other.bomD.id)
        scope = mine
        assertThat(paths(impact(third)["items"].single())).containsExactly(listOf("G"))

        jdbc.update("update pdm_bom_view set usage_code = 'MBOM' where id = ?", shared.bomC.id)
        assertThat(paths(impact(shared.eco)["items"].single())).containsExactly(listOf("B", "D"))
    }

    @Test
    fun `과거 EBOM 개정을 MBOM만 고정하고 최신 EBOM은 고정하지 않으면 영향 역조회 결과에서 제외된다`() {
        val shared = Shared()
        // C의 발행된 EBOM(A.1)을 원본으로 MBOM을 만들고 발행한다. 이 MBOM은 B의 과거 EBOM(A.1)을 고정한다.
        val mbomC = write(
            scope, "POST", "/boms/mbom",
            mapOf("sourceBomId" to shared.bomC.id, "sourceRevisionId" to shared.bomC.revisionId), scope.editor, 201,
        )
        release(listOf("BOM" to mbomC))
        val releasedMbom = get(scope, "/boms/${mbomC.id}")["item"]
        assertThat(releasedMbom["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(releasedMbom["source"]["ebomRevisionId"].asText()).isEqualTo(shared.bomC.revisionId)
        assertThat(releasedMbom["lines"].single()["childBomRevisionId"].asText()).isEqualTo(shared.bomB.revisionId)

        // B의 새 개정은 A를 빼고 F를 넣으며, C의 최신 EBOM은 B의 새 개정으로 갈아탄다.
        val f = part("F")
        release(listOf("PART" to f))
        val secondB = repin(shared.bomB, shared.b, line(f))
        repin(shared.bomC, shared.c, line(shared.b, secondB))
        // D만 아직 과거 B를 고정하는 동안에는 D 경로만 나오고 MBOM 경로는 나오지 않는다.
        val beforeRepinD = impact(shared.eco)["items"].single()
        assertThat(paths(beforeRepinD)).containsExactly(listOf("B", "D"))
        assertThat(superseded(beforeRepinD)).containsExactly(shared.bomB.revisionId)

        // D까지 B의 새 개정으로 갈아타면 과거 B(A.1)를 고정하는 것은 발행된 MBOM뿐이다.
        repin(shared.bomD, shared.d, line(shared.b, secondB))

        val item = impact(shared.eco)["items"].single()
        assertThat(item["status"].asText()).isEqualTo("CALCULATED")
        assertThat(item["usedIn"]).isEmpty()
        assertThat(superseded(item)).isEmpty()
    }

    @Test
    fun `BOM 대상은 개정 비교와 같은 직속 행 차이를 보여 준다`() {
        val shared = Shared()
        val h = part("H")
        val draft = revise("BOM", shared.bomB, root = shared.b)
        val kept = draft["lines"].single()
        val changed = mapOf("lineKey" to kept["lineKey"].asText()) + line(shared.a, quantity = "3")
        write(scope, "PUT", "/boms/${draft.id}", mapOf("rootPartRevisionId" to shared.b.revisionId, "lines" to listOf(changed, line(h, sortNo = 2))), scope.editor)
        val eco = eco(item("BOM", draft, from = shared.bomB), item("PART", h))

        val (bomItem, partItem) = impact(eco)["items"].toList()
        assertThat(bomItem["status"].asText()).isEqualTo("CALCULATED")
        assertThat(bomItem["usedIn"].isNull).isTrue()
        assertThat(bomItem["lineChanges"].flatMap { it["kinds"] }.map { it.asText() }).containsExactlyInAnyOrder("QUANTITY_CHANGED", "ADDED")
        val diff = get(scope, "/boms/${draft.id}/diff?fromRevisionId=${shared.bomB.revisionId}&toRevisionId=${draft.revisionId}")["item"]
        assertThat(bomItem["lineChanges"]).isEqualTo(diff["entries"])
        assertThat(partItem["status"].asText()).isEqualTo("FIRST_RELEASE")
    }

    @Test
    fun `하위 BOM을 갈아타면 앞뒤 개정 이름이 보이고 고정하지 않은 행에는 필드가 없다`() {
        val shared = Shared()
        val nextB = repin(shared.bomB, shared.b, line(shared.a))
        val draft = revise("BOM", shared.bomC, root = shared.c)
        val key = mapOf("lineKey" to draft["lines"].single()["lineKey"].asText())
        val lines = listOf(key + line(shared.b, nextB), line(shared.a, sortNo = 2))
        write(scope, "PUT", "/boms/${draft.id}", mapOf("rootPartRevisionId" to shared.c.revisionId, "lines" to lines), scope.editor)

        val changes = impact(eco(item("BOM", draft, from = shared.bomC)))["items"].single()["lineChanges"].associateBy { it["kinds"].single().asText() }

        val switched = changes.getValue("REVISION_CHANGED")
        fun childBom(line: JsonNode) = line["childBomRevisionId"].asText() to "${line["childBomRevisionLabel"].asText()}.${line["childBomIteration"].asInt()}"
        assertThat(childBom(switched["before"])).isEqualTo(shared.bomB.revisionId to "A.1")
        assertThat(childBom(switched["after"])).isEqualTo(nextB.revisionId to "B.1")
        val unpinned = changes.getValue("ADDED")["after"]
        assertThat(unpinned["childBomRevisionId"].isNull).isTrue()
        assertThat(unpinned.has("childBomRevisionLabel")).isFalse()
        assertThat(unpinned.has("childBomIteration")).isFalse()
        // BOM 상세도 같은 행을 쓴다.
        assertThat(get(scope, "/boms/${draft.id}")["item"]["lines"].toList()).containsExactly(switched["after"], unpinned)
    }

    @Test
    fun `하위 BOM을 고정한 행이 늘어도 질의 수가 늘지 않는다`() {
        fun queriesAt(size: Int): Int {
            scope = newScope()
            val leaf = part("L")
            val children = List(size) { part("S-${10 + it}") }
            val childBoms = children.map { bom(it, line(leaf)) }
            val root = part("R")
            fun lines(quantity: String) = children.mapIndexed { index, child -> line(child, childBoms[index], quantity, index + 1) }
            val rootBom = bom(root, *lines("1").toTypedArray())
            release((children + listOf(leaf, root)).map { "PART" to it } + (childBoms + listOf(rootBom)).map { "BOM" to it })
            val draft = revise("BOM", rootBom, root = root)
            val keys = draft["lines"].associate { it["childPartId"].asText() to it["lineKey"].asText() }
            val changed = lines("2").map { it + ("lineKey" to keys.getValue(it["childPartId"] as String)) }
            write(scope, "PUT", "/boms/${draft.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to changed), scope.editor)
            val eco = eco(item("BOM", draft, from = rootBom))

            lateinit var entries: List<JsonNode>
            val captured = sql.capture { entries = impact(eco)["items"].single()["lineChanges"].toList() }
            assertThat(entries).hasSize(size).allSatisfy { assertThat(it["after"]["childBomRevisionLabel"].asText()).isEqualTo("A") }
            return captured.statements.size
        }

        assertThat(queriesAt(12)).isEqualTo(queriesAt(2))
    }

    @Test
    fun `영향이 없는 것과 첫 발행과 계산하지 않는 문서를 구분한다`() {
        val unused = part("U")
        release(listOf("PART" to unused))
        val fresh = part("N")
        val freshBom = bom(fresh, line(unused))
        val document = write(scope, "POST", "/documents", mapOf("number" to "DOC", "title" to "도면"), scope.editor, 201)
        val eco = eco(item("PART", revise("PART", unused), from = unused), item("PART", fresh), item("BOM", freshBom), item("DOCUMENT", document))

        val items = impact(eco)["items"].toList()
        assertThat(items.map { it["status"].asText() }).containsExactly("CALCULATED", "FIRST_RELEASE", "FIRST_RELEASE", "NOT_APPLICABLE")
        assertThat(items.first()["usedIn"]).isEmpty()
        assertThat(superseded(items.first())).isEmpty()
        items.drop(1).forEach {
            assertThat(it["usedIn"].isNull).isTrue()
            assertThat(it["supersededBomRevisionIds"].isNull).isTrue()
            assertThat(it["lineChanges"].isNull).isTrue()
        }
        assertThat(impact(eco())["items"]).isEmpty()
    }

    @Test
    fun `전개 상한에 걸리면 200으로 일부만 주고 걸린 대상을 표시한다`() {
        // 단마다 하위를 18행에서 쓰므로 경로가 18의 3제곱, 5,832개가 된다.
        val leaf = part("L")
        val side = part("S")
        var child = leaf
        var childBom: JsonNode? = null
        val created = mutableListOf("PART" to leaf, "PART" to side)
        repeat(3) { level ->
            val root = part("T-$level")
            val lines = (1..18).map { line(child, childBom, sortNo = it) } + if (level == 0) listOf(line(side, sortNo = 19)) else emptyList()
            val bom = bom(root, *lines.toTypedArray())
            created += listOf("PART" to root, "BOM" to bom)
            child = root
            childBom = bom
        }
        release(created)
        val lonely = part("Z")
        release(listOf("PART" to lonely))
        val eco = eco(
            item("PART", revise("PART", leaf), from = leaf),
            item("PART", revise("PART", side), from = side),
            item("PART", revise("PART", lonely), from = lonely),
        )

        val impact = impact(eco)
        assertThat(impact["partial"].asBoolean()).isTrue()
        val (first, second, third) = impact["items"].toList()
        assertThat(first["status"].asText()).isEqualTo("PARTIAL")
        assertThat(first["usedIn"].size()).isBetween(1, 5000)
        assertThat(paths(first).map { it.size }).containsOnly(3)
        // 상한은 ECO 전체에 한 번이다. 뒤의 대상은 쓰는 곳이 있는데도 비어 있을 수 있어 PARTIAL로 구분한다.
        assertThat(second["status"].asText()).isEqualTo("PARTIAL")
        assertThat(second["usedIn"]).isEmpty()
        assertThat(third["status"].asText()).isEqualTo("CALCULATED")
        assertThat(third["usedIn"]).isEmpty()
    }

    @Test
    fun `경로마다 되풀이되는 단계가 많으면 결과 크기 상한에 걸린다`() {
        // 아래 20단은 한 줄이고 위 3단은 10행씩이다. 전개는 1,130단계뿐이지만 23단 경로가 1,000개라 담는 단계는 23,000개다.
        val leaf = part("L")
        var child = leaf
        var childBom: JsonNode? = null
        val created = mutableListOf("PART" to leaf)
        repeat(23) { level ->
            val root = part("T-${10 + level}")
            val bom = bom(root, *(1..if (level < 20) 1 else 10).map { line(child, childBom, sortNo = it) }.toTypedArray())
            created += listOf("PART" to root, "BOM" to bom)
            child = root
            childBom = bom
        }
        release(created)

        // 응답이 10MB를 넘어 테스트 메모리로 다루기 어려우므로 HTTP 대신 같은 계산을 바로 부른다.
        val draft = revise("PART", leaf)
        val usages = impacts.usagesOfReleased(scope.id, listOf(ReleaseItem("PART", leaf.id, leaf.revisionId, draft.revisionId))).values.single()
        assertThat(usages.partial).isTrue()
        assertThat(usages.paths.map { it.steps.size }).hasSize(20_000 / 23).containsOnly(23)
    }

    @Test
    fun `바뀐 BOM 두 개와 품목이 섞여도 대상마다 자기 영향만 담는다`() {
        val shared = Shared()
        fun requantify(released: JsonNode, root: JsonNode, child: JsonNode, childBom: JsonNode?, quantity: String): JsonNode {
            val draft = revise("BOM", released, root)
            val key = mapOf("lineKey" to draft["lines"].single()["lineKey"].asText())
            return write(
                scope, "PUT", "/boms/${draft.id}",
                mapOf("rootPartRevisionId" to root.revisionId, "lines" to listOf(key + line(child, childBom, quantity))), scope.editor,
            )
        }
        val changedC = requantify(shared.bomC, shared.c, shared.b, shared.bomB, "3")
        val changedB = requantify(shared.bomB, shared.b, shared.a, null, "7")
        val eco = eco(item("BOM", changedC, from = shared.bomC), item("PART", get(scope, "/parts/${shared.a.id}")["item"], from = shared.a), item("BOM", changedB, from = shared.bomB))

        val (first, part, second) = impact(eco)["items"].toList()
        assertThat(first["lineChanges"].single()["after"]["quantity"].asText()).isEqualTo("3")
        assertThat(first["lineChanges"].single()["after"]["childPartNumber"].asText()).isEqualTo("B")
        assertThat(paths(part)).containsExactly(listOf("B", "C"), listOf("B", "D"))
        assertThat(second["lineChanges"].single()["before"]["quantity"].asText()).isEqualTo("1")
        assertThat(second["lineChanges"].single()["after"]["quantity"].asText()).isEqualTo("7")
    }

    @Test
    fun `범위 멤버와 ADMIN만 읽고 없는 ECO와 다른 범위의 ECO는 404다`() {
        val shared = Shared()
        val path = "${scope.path}/ecos/${shared.eco}/impact"
        val expected = call("GET", path, scope.editor).expect(200)
        listOf(scope.manager, scope.approver, scope.viewer, login(SystemRole.ADMIN)).forEach { assertThat(call("GET", path, it).expect(200)).isEqualTo(expected) }
        call("GET", path, scope.outsider).expect(403, "FORBIDDEN")
        call("GET", path, null).expect(401, "UNAUTHENTICATED")

        val other = newScope()
        listOf(shared.eco, UUID.randomUUID().toString(), shared.eco.uppercase()).forEach {
            val target = if (it == shared.eco) other else scope
            call("GET", "${target.path}/ecos/$it/impact", target.manager).expect(404, "NOT_FOUND")
        }
    }

    @Test
    fun `조회해도 버전과 감사와 데이터가 그대로다`() {
        val shared = Shared()
        val tables = listOf("core_audit_log", "core_revision", "pdm_eco_item", "pdm_bom_line")
        fun state() = tables.map { jdbc.queryForObject("select count(*) from $it", Int::class.java) } + get(scope, "/audit")["items"] + get(scope, "/ecos/${shared.eco}")

        val before = state()
        val captured = sql.capture { impact(shared.eco) }
        assertThat(captured.statements.filter { it.isInsert || it.isUpdate || it.isForUpdate }).isEmpty()
        assertThat(state()).isEqualTo(before)
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    private fun impact(ecoId: String): JsonNode = get(scope, "/ecos/$ecoId/impact")["item"]

    /** 경로마다 상위 품번. 앞이 직속이다. */
    private fun paths(item: JsonNode): List<List<String>> = item["usedIn"].map { path -> path["steps"].map { it["rootPartNumber"].asText() } }

    private fun revisionPaths(item: JsonNode): List<List<String>> = item["usedIn"].map { path -> path["steps"].map { it["bomRevisionId"].asText() } }

    private fun superseded(item: JsonNode): List<String> = item["supersededBomRevisionIds"].map { it.asText() }

    /** BOM의 새 개정을 [lines]로 바꿔 발행한다. */
    private fun repin(released: JsonNode, root: JsonNode, vararg lines: Map<String, Any?>): JsonNode {
        val draft = revise("BOM", released, root = root)
        val saved = write(scope, "PUT", "/boms/${draft.id}", mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines.toList()), scope.editor)
        release(listOf("BOM" to saved), mapOf(released.id to released))
        return saved
    }

    private fun item(type: String, target: JsonNode, from: JsonNode? = null) =
        mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to from?.revisionId, "toRevisionId" to target.revisionId)

    /** 대상을 저장한 ECO 초안의 ID. */
    private fun eco(vararg items: Map<String, Any?>): String {
        val id = write(scope, "POST", "/ecos", mapOf("number" to "ECO-${UUID.randomUUID().toString().take(8)}", "title" to "변경"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items.toList()), scope.editor)
        return id
    }

    private fun submit(ecoId: String): String =
        write(scope, "POST", "/ecos/$ecoId/submit", mapOf("approverIds" to listOf(uid(scope.approver))), scope.editor)["lastApprovalId"].asText()

    /** [previous]는 대상 ID → 직전 발행본이다. */
    private fun release(targets: List<Pair<String, JsonNode>>, previous: Map<String, JsonNode> = emptyMap()) {
        val approvalId = submit(eco(*targets.map { (type, target) -> item(type, target, previous[target.id]) }.toTypedArray()))
        val decided = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }

    private fun revise(type: String, released: JsonNode, root: JsonNode? = null): JsonNode {
        val path = if (type == "BOM") "boms" else "parts"
        val body = mapOf("change" to "NEW_REVISION") + if (root == null) emptyMap() else mapOf("rootPartRevisionId" to root.revisionId)
        return write(scope, "POST", "/$path/${released.id}/revisions", body, scope.editor, 201)
    }
}
