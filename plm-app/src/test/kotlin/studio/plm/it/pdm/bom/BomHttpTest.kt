package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.app.demo.DemoSeedService
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.PdmDemoFixtures
import studio.plm.pdm.api.PdmRefs
import java.util.UUID

@PdmIntegrationTest
class BomHttpTest(
    @Autowired private val revisions: RevisionService,
    @Autowired private val txManager: PlatformTransactionManager,
    @Autowired private val seeds: DemoSeedService,
) : PdmFixture() {
    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        scope = newScope()
    }

    @Test
    fun `BOM-01 직접·간접 순환을 거부하고 실패 시 버전·감사·라인을 롤백한다`() {
        val a = createPart("B-100")
        val b = createPart("B-110")
        val c = createPart("B-120")
        val bomA = createBom(a)
        putBom(bomA, a, listOf(line(b, sortNo = 1)))
        val bomB = createBom(b)
        putBom(bomB, b, listOf(line(c, sortNo = 1)))
        val bomC = createBom(c)
        val before = scope.version
        val auditBefore = get(scope, "/audit")["items"].size()

        val indirect = call(
            "PUT",
            "${scope.path}/boms/${bomC["id"].asText()}",
            scope.editor,
            before,
            mapOf("rootPartRevisionId" to c["revision"]["revisionId"].asText(), "lines" to listOf(line(a))),
        )
        indirect.expect(409, "BOM_CYCLE")
        assertThat(indirect.json["violations"].map { it["code"].asText() }).contains("COMPONENT_CYCLE")

        val direct = call(
            "PUT",
            "${scope.path}/boms/${bomA["id"].asText()}",
            scope.editor,
            before,
            mapOf(
                "rootPartRevisionId" to a["revision"]["revisionId"].asText(),
                "lines" to listOf(line(b, sortNo = 1), line(a, sortNo = 2)),
            ),
        )
        direct.expect(409, "BOM_CYCLE")
        assertThat(direct.json["violations"].map { it["code"].asText() }).contains("COMPONENT_CYCLE")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(auditBefore)
        assertThat(get(scope, "/boms/${bomC["id"].asText()}")["item"]["lines"]).isEmpty()
    }

    @Test
    fun `BOM-02 공유 하위 조립품이 경로마다 따로 나오고 누계 수량이 정확`() {
        val root = createPart("B-200")
        val shared = createPart("B-210")
        val leaf = createPart("B-220")
        val sharedBom = createBom(shared)
        val sharedLines = putBom(sharedBom, shared, listOf(line(leaf, "2", 1)))
        val sharedRevision = sharedBom["revision"]["revisionId"].asText()
        val leafKey = sharedLines["lines"][0]["lineKey"].asText()

        val rootBom = createBom(root)
        val saved = putBom(
            rootBom,
            root,
            listOf(
                line(shared, "3", 1, childBomRevisionId = sharedRevision),
                line(shared, "5", 2, childBomRevisionId = sharedRevision),
            ),
        )
        val firstKey = saved["lines"][0]["lineKey"].asText()
        val secondKey = saved["lines"][1]["lineKey"].asText()
        val tree = get(scope, "/boms/${rootBom["id"].asText()}/tree")["item"]
        val actual = tree["nodes"].map { node -> node["path"].map { it.asText() } to node["totalQuantity"].asText() }
        assertThat(actual).containsExactly(
            listOf(firstKey) to "3",
            listOf(firstKey, leafKey) to "6",
            listOf(secondKey) to "5",
            listOf(secondKey, leafKey) to "10",
        )
    }

    @Test
    fun `BOM-03 하위 BOM의 루트 개정과 자품목 개정 불일치를 거부한다`() {
        val shared = createPart("B-300")
        val other = createPart("B-310")
        val sharedBom = createBom(shared)
        val before = scope.version
        val mismatch = call(
            "PUT",
            "${scope.path}/boms/${sharedBom["id"].asText()}",
            scope.editor,
            before,
            mapOf(
                "rootPartRevisionId" to shared["revision"]["revisionId"].asText(),
                "lines" to listOf(
                    line(other, childBomRevisionId = sharedBom["revision"]["revisionId"].asText()),
                ),
            ),
        )
        mismatch.expect(400, "INVALID_INPUT")
        assertThat(mismatch.json["violations"].map { it["code"].asText() }).contains("COMPONENT_MISMATCH")
        val wrongRevision = call(
            "PUT",
            "${scope.path}/boms/${sharedBom["id"].asText()}",
            scope.editor,
            before,
            mapOf(
                "rootPartRevisionId" to shared["revision"]["revisionId"].asText(),
                "lines" to listOf(
                    line(other, childPartRevisionId = shared["revision"]["revisionId"].asText()),
                ),
            ),
        )
        wrongRevision.expect(400, "INVALID_INPUT")
        assertThat(wrongRevision.json["violations"].map { it["code"].asText() }).contains("COMPONENT_MISMATCH")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(get(scope, "/boms/${sharedBom["id"].asText()}")["item"]["lines"]).isEmpty()
    }

    @Test
    fun `BOM-04 직접·간접 역조회의 모든 경로`() {
        val shared = createPart("B-400")
        val leaf = createPart("B-410")
        val first = createPart("B-420")
        val second = createPart("B-430")
        val sharedBom = createBom(shared)
        putBom(sharedBom, shared, listOf(line(leaf, "2", 1)))
        val sharedRevision = sharedBom["revision"]["revisionId"].asText()
        val firstBom = createBom(first)
        putBom(firstBom, first, listOf(line(shared, "3", 1, childBomRevisionId = sharedRevision)))
        val secondBom = createBom(second)
        putBom(secondBom, second, listOf(line(shared, "7", 1, childBomRevisionId = sharedRevision)))

        val leafPaths = get(scope, "/parts/${leaf["id"].asText()}/where-used")["items"]
        assertThat(leafPaths).hasSize(2)
        assertThat(leafPaths).allSatisfy { path ->
            val steps = path["steps"]
            assertThat(steps.size()).isEqualTo(2)
            assertThat(steps[0]["bomId"].asText()).isEqualTo(sharedBom["id"].asText())
            assertThat(steps[0]["quantity"].asText()).isEqualTo("2")
        }
        assertThat(leafPaths.map { it["steps"][1]["rootPartNumber"].asText() }).containsExactlyInAnyOrder("B-420", "B-430")
        assertThat(leafPaths.map { it["steps"][1]["quantity"].asText() }).containsExactlyInAnyOrder("3", "7")

        val direct = get(scope, "/parts/${shared["id"].asText()}/where-used")["items"]
        assertThat(direct).hasSize(2)
        assertThat(direct).allSatisfy { assertThat(it["steps"].size()).isEqualTo(1) }
        assertThat(direct.map { it["steps"][0]["bomId"].asText() })
            .containsExactlyInAnyOrder(firstBom["id"].asText(), secondBom["id"].asText())
    }

    @Test
    fun `BOM-05 lineKey 기준 추가·삭제·수량·개정 diff`() {
        val root = createPart("B-500")
        val c1 = createPart("B-510")
        val c2 = createPart("B-520")
        val c3 = createPart("B-530")
        val bom = createBom(root)
        val first = putBom(
            bom,
            root,
            listOf(line(c1, "1", 1), line(c2, "2", 2), line(c3, "3", 3)),
        )
        val keys = first["lines"].associate { it["childPartId"].asText() to it["lineKey"].asText() }
        val k1 = keys.getValue(c1["id"].asText())
        val k2 = keys.getValue(c2["id"].asText())
        val k3 = keys.getValue(c3["id"].asText())
        val firstRevision = bom["revision"]["revisionId"].asText()

        val c2Next = createRevision(c2, "NEW_ITERATION")
        val second = write(
            scope,
            "POST",
            "/boms/${bom["id"].asText()}/revisions",
            mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to root["revision"]["revisionId"].asText()),
            scope.editor,
            201,
        )
        assertThat(second["lines"].map { it["lineKey"].asText() }).containsExactlyInAnyOrder(k1, k2, k3)
        val secondRevision = second["revision"]["revisionId"].asText()

        val beforeFailed = scope.version
        call(
            "PUT",
            "${scope.path}/boms/${bom["id"].asText()}",
            scope.editor,
            beforeFailed,
            mapOf(
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "lines" to listOf(line(c1, lineKey = "unknown-line-key")),
            ),
        ).expect(400, "INVALID_INPUT")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(beforeFailed)

        val changed = write(
            scope,
            "PUT",
            "/boms/${bom["id"].asText()}",
            mapOf(
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "lines" to listOf(
                    line(c1, "1", 1, lineKey = k1),
                    line(
                        c2,
                        "4",
                        2,
                        lineKey = k2,
                        childPartRevisionId = c2Next["revision"]["revisionId"].asText(),
                    ),
                    line(c1, "5", 4),
                ),
            ),
        )
        val newKey = changed["lines"].map { it["lineKey"].asText() }.first { it != k1 && it != k2 }
        val entries = get(scope, "/boms/${bom["id"].asText()}/diff?fromRevisionId=$firstRevision&toRevisionId=$secondRevision")["item"]["entries"]
        val byKey = entries.associateBy { it["lineKey"].asText() }
        assertThat(byKey.keys).containsExactlyInAnyOrder(k2, k3, newKey)
        assertThat(byKey.getValue(k2)["kinds"].map { it.asText() })
            .containsExactlyInAnyOrder("QUANTITY_CHANGED", "REVISION_CHANGED")
        assertThat(byKey.getValue(k2)["before"]["quantity"].asText()).isEqualTo("2")
        assertThat(byKey.getValue(k2)["after"]["quantity"].asText()).isEqualTo("4")
        assertThat(byKey.getValue(k2)["after"]["childPartRevisionId"].asText())
            .isEqualTo(c2Next["revision"]["revisionId"].asText())
        assertThat(byKey.getValue(k3)["kinds"].map { it.asText() }).containsExactly("REMOVED")
        assertThat(byKey.getValue(k3)["after"].isNull).isTrue()
        assertThat(byKey.getValue(newKey)["kinds"].map { it.asText() }).containsExactly("ADDED")
        assertThat(byKey.getValue(newKey)["before"].isNull).isTrue()
    }

    @Test
    fun `BOM-06 발행 BOM은 하위 품목이 새로 개정돼도 불변`() {
        val root = createPart("B-600")
        val child = createPart("B-610")
        val bom = createBom(root)
        putBom(bom, root, listOf(line(child, "2", 1)))
        val childRevision = child["revision"]["revisionId"].asText()
        val bomRevision = bom["revision"]["revisionId"].asText()
        releaseRevision(root["revision"]["revisionId"].asText())
        releaseRevision(childRevision)
        releaseRevision(bomRevision)

        val newer = createRevision(child, "NEW_REVISION")
        assertThat(newer["revision"]["revisionLabel"].asText()).isEqualTo("B")
        val detail = get(scope, "/boms/${bom["id"].asText()}")["item"]
        assertThat(detail["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertThat(detail["lines"].single()["childPartRevisionId"].asText()).isEqualTo(childRevision)
        assertThat(detail["lines"].single()["childPartRevisionLabel"].asText()).isEqualTo("A")
        assertThat(detail["lines"].single()["childPartIteration"].asInt()).isEqualTo(1)
        val tree = get(scope, "/boms/${bom["id"].asText()}/tree")["item"]
        assertThat(tree["nodes"].single()["line"]["childPartRevisionId"].asText()).isEqualTo(childRevision)
        val before = scope.version
        call(
            "PUT",
            "${scope.path}/boms/${bom["id"].asText()}",
            scope.editor,
            before,
            mapOf(
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "lines" to emptyList<Any>(),
            ),
        ).expect(409, "INVALID_TRANSITION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
    }

    @Test
    fun `BOM-08 MBOM 요청 400`() {
        val root = createPart("B-800")
        val before = scope.version
        val auditBefore = get(scope, "/audit")["items"].size()
        val reply = call(
            "POST",
            scope.path + "/boms",
            scope.editor,
            before,
            mapOf(
                "rootPartId" to root["id"].asText(),
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "usage" to "MBOM",
            ),
        )
        reply.expect(400, "INVALID_INPUT")
        call(
            "POST",
            scope.path + "/boms",
            scope.editor,
            before,
            mapOf(
                "rootPartId" to root["id"].asText(),
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "usage" to "XBOM",
            ),
        ).expect(400, "INVALID_INPUT")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(auditBefore)
        assertThat(get(scope, "/boms")["items"]).isEmpty()
    }

    @Test
    fun `BOM-09 사용 중인 BOM의 루트 개정 변경 409 REFERENCE_IN_USE`() {
        val shared = createPart("B-900")
        val parent = createPart("B-910")
        val sharedBom = createBom(shared)
        val parentBom = createBom(parent)
        putBom(
            parentBom,
            parent,
            listOf(line(shared, childBomRevisionId = sharedBom["revision"]["revisionId"].asText())),
        )
        val next = createRevision(shared, "NEW_ITERATION")
        val before = scope.version
        call(
            "PUT",
            "${scope.path}/boms/${sharedBom["id"].asText()}",
            scope.editor,
            before,
            mapOf("rootPartRevisionId" to next["revision"]["revisionId"].asText(), "lines" to emptyList<Any>()),
        ).expect(409, "REFERENCE_IN_USE")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        assertThat(get(scope, "/boms/${sharedBom["id"].asText()}")["item"]["rootPartRevisionId"].asText())
            .isEqualTo(shared["revision"]["revisionId"].asText())
    }

    @Test
    fun `BOM-10 동시 저장은 한 건만 성공하고 다른 한 건은 409 STALE_VERSION`() {
        val root = createPart("B-1000")
        val first = createPart("B-1010")
        val second = createPart("B-1020")
        val bom = createBom(root)
        val version = scope.version
        fun body(child: JsonNode) = mapOf(
            "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
            "lines" to listOf(line(child, "1", 1)),
        )
        val results = race(
            { call("PUT", "${scope.path}/boms/${bom["id"].asText()}", scope.editor, version, body(first)) },
            { call("PUT", "${scope.path}/boms/${bom["id"].asText()}", scope.editor, version, body(second)) },
        )
        assertThat(results.map { it.status }).containsExactlyInAnyOrder(200, 409)
        results.single { it.status == 409 }.expect(409, "STALE_VERSION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version + 1)
        val saved = get(scope, "/boms/${bom["id"].asText()}")["item"]["lines"]
        assertThat(saved).hasSize(1)
        assertThat(saved.single()["childPartId"].asText()).isIn(first["id"].asText(), second["id"].asText())
    }

    @Test
    fun `BOM-11 첫 업무 SQL이 pdm_scope FOR UPDATE`() {
        val root = createPart("B-1100")
        val child = createPart("B-1110")
        val bom = createBom(root)
        val mark = sql.mark()
        write(
            scope,
            "PUT",
            "/boms/${bom["id"].asText()}",
            mapOf(
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "lines" to listOf(line(child, "1", 1)),
            ),
        )
        val captured = sql.since(mark)
        val business = captured.transactions().filter { tx -> tx.any { it.isInsert || it.isUpdate || it.isDelete } }
        assertThat(business).hasSize(1)
        val first = business.single().first()
        assertThat(first.isForUpdate).describedAs(captured.toString()).isTrue()
        assertThat(first.touches("pdm_scope")).describedAs(first.sql).isTrue()
        assertThat(first.sql!!.lowercase()).doesNotContain(" join ")
    }

    @Test
    fun `BOM 고정 개정 부재는 404이고 최신본으로 대체하지 않는다`() {
        val root = createPart("B-1200")
        val bom = createBom(root)
        val missing = UUID.randomUUID().toString()
        val bomId = bom["id"].asText()
        val revisionId = bom["revision"]["revisionId"].asText()
        call("GET", "${scope.path}/boms/$bomId?revisionId=$missing", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/boms/$bomId/tree?revisionId=$missing", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/boms/$bomId/diff?fromRevisionId=$missing&toRevisionId=$revisionId", scope.viewer)
            .expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/boms/$bomId/diff?fromRevisionId=$revisionId&toRevisionId=$missing", scope.viewer)
            .expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/parts/${root["id"].asText()}/where-used?revisionId=$missing", scope.viewer)
            .expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/boms/$missing", scope.viewer).expect(404, "NOT_FOUND")
    }

    @Test
    fun `BOM 권한·교차 범위·메서드·입력 오류를 계약대로 매핑한다`() {
        val root = createPart("B-1300")
        val bom = createBom(root)
        val bomId = bom["id"].asText()
        val other = newScope()
        val foreign = createPart("B-1300", sc = other, login = other.editor)
        call("GET", "${scope.path}/boms/${foreign["id"].asText()}", scope.viewer).expect(404, "NOT_FOUND")
        call("GET", "${scope.path}/boms?partId=${foreign["id"].asText()}", scope.viewer).expect(404, "NOT_FOUND")
        call(
            "POST",
            scope.path + "/boms",
            scope.editor,
            scope.version,
            mapOf(
                "rootPartId" to root["id"].asText(),
                "rootPartRevisionId" to foreign["revision"]["revisionId"].asText(),
            ),
        ).expect(404, "NOT_FOUND")
        val body = mapOf(
            "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
            "lines" to emptyList<Any>(),
        )
        listOf(scope.manager, scope.editor2, scope.viewer, scope.outsider).forEach { login ->
            call("PUT", "${scope.path}/boms/$bomId", login, scope.version, body).expect(403, "FORBIDDEN")
        }
        call("GET", scope.path + "/boms", null).expect(401, "UNAUTHENTICATED")
        call("POST", scope.path + "/boms", scope.editor, null, mapOf("rootPartId" to root["id"].asText()))
            .expect(400, "INVALID_INPUT")
        call("POST", scope.path + "/boms", scope.editor, scope.version - 1, mapOf(
            "rootPartId" to root["id"].asText(),
            "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
        )).expect(409, "STALE_VERSION")
        call("PATCH", "${scope.path}/boms/$bomId", scope.editor).expect(405, "METHOD_NOT_ALLOWED")
        val zero = call(
            "PUT",
            "${scope.path}/boms/$bomId",
            scope.editor,
            scope.version,
            mapOf(
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "lines" to listOf(line(root, "0", 1)),
            ),
        )
        zero.expect(400, "INVALID_INPUT")
        val duplicateRoot = call(
            "POST",
            scope.path + "/boms",
            scope.editor,
            scope.version,
            mapOf(
                "rootPartId" to root["id"].asText(),
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
            ),
        )
        duplicateRoot.expect(409, "DUPLICATE")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    @Test
    fun `수량은 양수 10진 문자열이고 단위가 필요하다`() {
        val root = createPart("B-1400")
        val child = createPart("B-1410")
        val bom = createBom(root)
        val before = scope.version
        listOf(
            "0" to "OUT_OF_RANGE",
            "0.000000" to "OUT_OF_RANGE",
            "-1" to "INVALID_FORMAT",
            "1e3" to "INVALID_FORMAT",
            "1.1234567" to "INVALID_FORMAT",
            "1234567890123" to "INVALID_FORMAT",
            "" to "INVALID_FORMAT",
            " 1" to "INVALID_FORMAT",
        ).forEach { (quantity, violation) ->
            val reply = call(
                "PUT",
                "${scope.path}/boms/${bom["id"].asText()}",
                scope.editor,
                before,
                mapOf(
                    "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                    "lines" to listOf(line(child, quantity, 1)),
                ),
            )
            reply.expect(400, "INVALID_INPUT")
            assertThat(reply.json["violations"].map { it["code"].asText() }).contains(violation)
        }
        listOf("", " ", "E".repeat(17)).forEach { unit ->
            val reply = call(
                "PUT",
                "${scope.path}/boms/${bom["id"].asText()}",
                scope.editor,
                before,
                mapOf(
                    "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                    "lines" to listOf(line(child, "1", 1).toMutableMap().also { it["unit"] = unit }),
                ),
            )
            reply.expect(400, "INVALID_INPUT")
            assertThat(reply.json["violations"].map { it["code"].asText() }).contains("OUT_OF_RANGE")
        }
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before)
        val saved = putBom(bom, root, listOf(line(child, "123456789012.123456", 1)))
        assertThat(saved["lines"].single()["quantity"].asText()).isEqualTo("123456789012.123456")
        assertThat(saved["lines"].single()["unit"].asText()).isEqualTo("EA")
    }

    @Test
    fun `데모는 품목과 다단계 EBOM을 시드하고 재실행해도 덮지 않는다`() {
        seeds.seedAll()
        val seededScope = call("GET", "/pdm/scopes", "engineer").expect(200)["items"]
            .single { it["code"].asText() == PdmDemoFixtures.SCOPE_MAIN }
        val scopeId = seededScope["id"].asText()
        val parts = call("GET", "/pdm/scopes/$scopeId/parts", "engineer").expect(200)["items"]
        assertThat(parts.map { it["number"].asText() }).contains("ACT-100", "ACT-110", "ACT-120", "ACT-130")
        val boms = call("GET", "/pdm/scopes/$scopeId/boms", "engineer").expect(200)["items"]
        assertThat(boms.map { it["rootPartNumber"].asText() }).contains("ACT-100", "ACT-110")
        val rootBom = boms.first { it["rootPartNumber"].asText() == "ACT-100" }
        val tree = call("GET", "/pdm/scopes/$scopeId/boms/${rootBom["id"].asText()}/tree", "engineer").expect(200)["item"]
        assertThat(tree["nodes"].size()).isGreaterThanOrEqualTo(4)
        val beforeVersion = call("GET", "/pdm/scopes/$scopeId", "engineer").expect(200)["scopeVersion"].asLong()
        val beforePartIds = parts.map { it["id"].asText() }.toSet()
        val beforeBomIds = boms.map { it["id"].asText() }.toSet()

        seeds.seedAll()
        val afterParts = call("GET", "/pdm/scopes/$scopeId/parts", "engineer").expect(200)["items"]
        val afterBoms = call("GET", "/pdm/scopes/$scopeId/boms", "engineer").expect(200)["items"]
        assertThat(afterParts.map { it["id"].asText() }.toSet()).containsExactlyInAnyOrderElementsOf(beforePartIds)
        assertThat(afterBoms.map { it["id"].asText() }.toSet()).containsExactlyInAnyOrderElementsOf(beforeBomIds)
        val afterTree = call("GET", "/pdm/scopes/$scopeId/boms/${rootBom["id"].asText()}/tree", "engineer").expect(200)["item"]
        assertThat(afterTree).isEqualTo(tree)
        assertThat(call("GET", "/pdm/scopes/$scopeId", "engineer").expect(200)["scopeVersion"].asLong()).isEqualTo(beforeVersion)
    }

    @Test
    fun `A-1 다른 범위 루트는 오래된 If-Match에도 404이고 상태가 불변이다`() {
        val other = newScope()
        val foreign = createPart("A1-ROOT", sc = other, login = other.editor)
        val valid = createPart("A1-001")
        val version = scope.version
        val stale = version - 1
        val auditBefore = get(scope, "/audit")["items"].size()
        call(
            "POST",
            scope.path + "/boms",
            scope.editor,
            stale,
            mapOf(
                "rootPartId" to foreign["id"].asText(),
                "rootPartRevisionId" to foreign["revision"]["revisionId"].asText(),
            ),
        ).expect(404, "NOT_FOUND")
        call(
            "POST",
            scope.path + "/boms",
            scope.editor,
            stale,
            mapOf(
                "rootPartId" to valid["id"].asText(),
                "rootPartRevisionId" to foreign["revision"]["revisionId"].asText(),
            ),
        ).expect(404, "NOT_FOUND")
        call(
            "POST",
            scope.path + "/boms",
            scope.editor,
            stale,
            mapOf(
                "rootPartId" to valid["id"].asText(),
                "rootPartRevisionId" to valid["revision"]["revisionId"].asText(),
            ),
        ).expect(409, "STALE_VERSION")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(auditBefore)
        assertThat(get(scope, "/boms")["items"]).isEmpty()
    }

    @Test
    fun `A-1 BOM 생성은 소속 404, 권한 403, 버전 409, 업무 400 순서로 거절한다`() {
        val other = newScope()
        val foreign = createPart("A1-ORDER-0", sc = other, login = other.editor)
        val root = createPart("A1-ORDER-1")
        val sibling = createPart("A1-ORDER-2")
        val version = scope.version
        val auditBefore = get(scope, "/audit")["items"].size()
        fun create(login: String, ifMatch: Long, part: JsonNode, revisionOf: JsonNode = part) = call(
            "POST",
            scope.path + "/boms",
            login,
            ifMatch,
            mapOf("rootPartId" to part["id"].asText(), "rootPartRevisionId" to revisionOf["revision"]["revisionId"].asText()),
        )

        create(scope.viewer, version - 1, foreign).expect(404, "NOT_FOUND")
        create(scope.viewer, version - 1, root).expect(403, "FORBIDDEN")
        create(scope.editor, version, foreign).expect(404, "NOT_FOUND")
        create(scope.editor, version - 1, root, revisionOf = sibling).expect(409, "STALE_VERSION")
        val mismatch = create(scope.editor, version, root, revisionOf = sibling).expect(400, "INVALID_INPUT")
        assertThat(mismatch["violations"].map { it["code"].asText() }).containsExactly("COMPONENT_MISMATCH")

        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(version)
        assertThat(get(scope, "/audit")["items"].size()).isEqualTo(auditBefore)
        assertThat(get(scope, "/boms")["items"]).isEmpty()
    }

    @Test
    fun `A-1 BOM 저장은 루트·자품목·하위 BOM의 소속 404를 권한과 버전보다 먼저 판정한다`() {
        val foreign = foreignAssembly("A1-PUT-F")
        val root = createPart("A1-PUT-0")
        val child = createPart("A1-PUT-1")
        val sibling = createPart("A1-PUT-2")
        val childBom = createBom(child)
        val bom = putBom(createBom(root), root, listOf(line(child, childBomRevisionId = childBom["revision"]["revisionId"].asText())))
        val path = "/boms/${bom["id"].asText()}"
        val version = scope.version
        val before = snapshot(path)
        val rootRevision = root["revision"]["revisionId"].asText()
        val foreignRevision = foreign.part["revision"]["revisionId"].asText()
        val missing = UUID.randomUUID().toString()
        fun put(login: String, ifMatch: Long, lines: List<Map<String, Any?>>, revision: String = rootRevision) =
            call("PUT", scope.path + path, login, ifMatch, mapOf("rootPartRevisionId" to revision, "lines" to lines))

        val outOfScope = mapOf(
            "다른 범위 루트 개정" to (foreignRevision to listOf(line(child))),
            "없는 루트 개정" to (missing to listOf(line(child))),
            "다른 범위 자품목" to (rootRevision to listOf(line(child), line(foreign.part, sortNo = 2))),
            "다른 범위 자품목 개정" to (rootRevision to listOf(line(child, childPartRevisionId = foreignRevision))),
            "없는 자품목 개정" to (rootRevision to listOf(line(child, childPartRevisionId = missing))),
            "다른 범위 하위 BOM 개정" to (rootRevision to listOf(line(child, childBomRevisionId = foreign.bomRevisionId))),
            "없는 하위 BOM 개정" to (rootRevision to listOf(line(child, childBomRevisionId = missing))),
        )
        val replies = outOfScope.flatMap { (name, body) ->
            listOf(
                "$name, 낡은 버전" to put(scope.editor, version - 1, body.second, body.first),
                "$name, 소유자 아님" to put(scope.editor2, version - 1, body.second, body.first),
                "$name, 현재 버전" to put(scope.editor, version, body.second, body.first),
            )
        }
        assertThat(replies.map { (name, reply) -> "$name: ${reply.status}" }).isEqualTo(replies.map { (name, _) -> "$name: 404" })

        // 소속이 맞으면 403 → 409 → 400 순서를 유지한다. 형식·업무 오류는 버전보다 앞서지 않는다.
        val mismatch = listOf(line(child, childPartRevisionId = sibling["revision"]["revisionId"].asText()))
        put(scope.editor2, version - 1, listOf(line(child))).expect(403, "FORBIDDEN")
        put(scope.editor, version - 1, listOf(line(child))).expect(409, "STALE_VERSION")
        put(scope.editor, version - 1, mismatch).expect(409, "STALE_VERSION")
        put(scope.editor, version - 1, listOf(line(child, sortNo = -1))).expect(409, "STALE_VERSION")
        put(scope.editor, version - 1, listOf(line(root))).expect(409, "STALE_VERSION")
        put(scope.editor, version, mismatch).expect(400, "INVALID_INPUT")
        put(scope.editor, version, listOf(line(child, sortNo = -1))).expect(400, "INVALID_INPUT")
        put(scope.editor, version, listOf(line(root))).expect(409, "BOM_CYCLE")
        assertThat(snapshot(path)).isEqualTo(before)

        write(scope, "PUT", path, mapOf("rootPartRevisionId" to rootRevision, "lines" to listOf(line(child, "2"))))
    }

    @Test
    fun `A-1 BOM 새 개정은 루트 개정의 소속 404를 권한과 버전보다 먼저 판정한다`() {
        val foreignRevision = foreignAssembly("A1-REV-F").part["revision"]["revisionId"].asText()
        val root = createPart("A1-REV-0")
        val rootRevision = root["revision"]["revisionId"].asText()
        val siblingRevision = createPart("A1-REV-1")["revision"]["revisionId"].asText()
        val path = "/boms/${createBom(root)["id"].asText()}"
        val version = scope.version
        val before = snapshot(path)
        fun revise(login: String, ifMatch: Long, revision: String, change: String = "NEW_ITERATION") =
            call("POST", "${scope.path}$path/revisions", login, ifMatch, mapOf("change" to change, "rootPartRevisionId" to revision))

        val replies = listOf(foreignRevision, UUID.randomUUID().toString()).flatMap { revision ->
            listOf(
                revise(scope.editor, version - 1, revision),
                revise(scope.editor2, version - 1, revision),
                revise(scope.editor, version, revision),
            )
        }
        assertThat(replies.map { it.status }).containsOnly(404)

        revise(scope.editor2, version - 1, rootRevision).expect(403, "FORBIDDEN")
        revise(scope.editor, version - 1, rootRevision).expect(409, "STALE_VERSION")
        revise(scope.editor, version - 1, siblingRevision).expect(409, "STALE_VERSION")
        revise(scope.editor, version, siblingRevision).expect(400, "INVALID_INPUT")
        revise(scope.editor, version, rootRevision, "NEW_REVISION").expect(409, "INVALID_TRANSITION")
        assertThat(snapshot(path)).isEqualTo(before)

        write(scope, "POST", "$path/revisions", mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to rootRevision), status = 201)
    }

    private class ForeignAssembly(val part: JsonNode, val bomRevisionId: String)

    /** 다른 범위에 품목과 그 품목이 루트인 BOM을 만든다. */
    private fun foreignAssembly(number: String): ForeignAssembly {
        val other = newScope()
        val part = createPart(number, sc = other)
        val body = mapOf("rootPartId" to part["id"].asText(), "rootPartRevisionId" to part["revision"]["revisionId"].asText())
        return ForeignAssembly(part, write(other, "POST", "/boms", body, status = 201)["revision"]["revisionId"].asText())
    }

    /** 거절된 쓰기가 바꾸면 안 되는 것: 버전, 감사, BOM 상세·라인, 개정 이력. */
    private fun snapshot(path: String): List<JsonNode> =
        listOf(get(scope)["scopeVersion"], get(scope, "/audit")["items"], get(scope, path)["item"], get(scope, "$path/revisions")["items"])

    private fun createPart(number: String, sc: Scope = scope, login: String = sc.editor): JsonNode =
        write(
            sc,
            "POST",
            "/parts",
            mapOf("number" to number, "name" to "품목 $number", "description" to "설명", "unit" to "EA"),
            login,
            201,
        )

    private fun createRevision(part: JsonNode, change: String): JsonNode =
        write(
            scope,
            "POST",
            "/parts/${part["id"].asText()}/revisions",
            mapOf("change" to change),
            scope.editor,
            201,
        )

    private fun createBom(root: JsonNode): JsonNode =
        write(
            scope,
            "POST",
            "/boms",
            mapOf(
                "rootPartId" to root["id"].asText(),
                "rootPartRevisionId" to root["revision"]["revisionId"].asText(),
                "usage" to "EBOM",
            ),
            scope.editor,
            201,
        )

    private fun putBom(bom: JsonNode, root: JsonNode, lines: List<Map<String, Any?>>): JsonNode =
        write(
            scope,
            "PUT",
            "/boms/${bom["id"].asText()}",
            mapOf("rootPartRevisionId" to root["revision"]["revisionId"].asText(), "lines" to lines),
            scope.editor,
        )

    private fun line(
        child: JsonNode,
        quantity: String = "1",
        sortNo: Int = 1,
        childBomRevisionId: String? = null,
        lineKey: String? = null,
        childPartRevisionId: String = child["revision"]["revisionId"].asText(),
    ): Map<String, Any?> = buildMap {
        if (lineKey != null) put("lineKey", lineKey)
        put("sortNo", sortNo)
        put("childPartId", child["id"].asText())
        put("childPartRevisionId", childPartRevisionId)
        if (childBomRevisionId != null) put("childBomRevisionId", childBomRevisionId)
        put("quantity", quantity)
        put("unit", "EA")
    }

    private fun releaseRevision(revisionId: String) {
        val actor = users.findActiveActor(scope.editor)!!
        TransactionTemplate(txManager).execute {
            revisions.transition(revisionId, LifecycleState.IN_REVIEW, PdmRefs.scope(scope.id), actor)
            revisions.transition(revisionId, LifecycleState.RELEASED, PdmRefs.scope(scope.id), actor)
        }
    }
}
