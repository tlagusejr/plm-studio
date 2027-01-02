package studio.plm.it.pdm.bom

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.jdbc.core.JdbcTemplate
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.util.UUID

/** MBOM 라인과 원본 라인의 대응을 함께 저장하는 HTTP 계약. */
@PdmIntegrationTest
class MbomLineMapHttpTest(@Autowired private val jdbc: JdbcTemplate) : BomTreeDepthFixture() {
    /** `mbom.md` 4장의 예. R이 X 9개, Y 2개, Y 3개를 쓰고 X는 하위 EBOM을 고정한다. */
    private inner class Sample {
        val r = part("R")
        val x = part("X")
        val y = part("Y")
        val z = part("Z")
        val bomX = bom(x, line(y))
        val ebom = bom(r, line(x, bomX, "9", 1), line(y, quantity = "2", sortNo = 2), line(y, quantity = "3", sortNo = 3))
        val e = keys(ebom)

        init {
            release(listOf(r, x, y, z).map { "PART" to it } + listOf(bomX, ebom).map { "BOM" to it })
        }

        val mbom = createMbom(ebom)
        val m = keys(mbom)

        /** X를 3+4+2로 나누고, Y 두 행을 하나로 합치고, 제조 전용 Z를 넣는다. */
        fun edited() = body(
            r,
            listOf(
                kept(m[0], line(x, bomX, "3", 1)), added("x2", line(x, bomX, "4", 2)), added("x3", line(x, bomX, "2", 3)),
                kept(m[1], line(y, quantity = "5", sortNo = 4)), added("z", line(z, sortNo = 5)),
            ),
            listOf(toKey(m[0], e[0]), toNew("x2", e[0]), toNew("x3", e[0]), toKey(m[1], e[1]), toKey(m[1], e[2])),
        )

        /** 지금의 라인과 대응을 그대로 보내는 요청. */
        fun unchanged() = body(
            r,
            listOf(kept(m[0], line(x, bomX, "9", 1)), kept(m[1], line(y, quantity = "2", sortNo = 2)), kept(m[2], line(y, quantity = "3", sortNo = 3))),
            m.zip(e).map { (key, source) -> toKey(key, source) },
        )
    }

    @Test
    fun `한 행을 나누고 두 행을 합치고 제조 전용 행을 넣으면 새 키를 임시 ID와 짝지어 돌려준다`() {
        val made = Sample()

        val saved = save(made.mbom, made.edited())

        val bom = saved["bom"]
        assertThat(bom).isEqualTo(get(scope, "/boms/${made.mbom.id}")["item"])
        val key = keys(bom)
        assertThat(saved["createdLines"].map { it["clientLineId"].asText() to it["lineKey"].asText() })
            .containsExactly("x2" to key[1], "x3" to key[2], "z" to key[4])
        assertThat(key[0] to key[3]).isEqualTo(made.m[0] to made.m[1])
        assertThat(key).doesNotContain(made.m[2], "x2", "x3", "z").doesNotHaveDuplicates()
        assertThat(links(bom)).containsExactly(
            key[0] to made.e[0], key[1] to made.e[0], key[2] to made.e[0], key[3] to made.e[1], key[3] to made.e[2],
        )
        assertThat(bom["source"]).isEqualTo(made.mbom["source"])
        assertThat(bom["unmappedSourceLineKeys"]).isEmpty()
        assertThat(bom["unmappedLineKeys"].map { it.asText() }).containsExactly(key[4])
        assertThat(bom["quantityComparisons"].map { listOf(it["state"].asText(), it["sourceTotal"].asText(), it["mbomTotal"].asText()) })
            .containsExactly(listOf("EQUAL", "9", "9"), listOf("EQUAL", "5", "5"))
        val audit = get(scope, "/audit")["items"].filter { it["subjectRef"]["entityId"].asText() == made.mbom.id }
        assertThat(audit.count { it["action"].asText() == "BOM_UPDATED" }).isEqualTo(1)
        val mapped = audit.single { it["action"].asText() == "MBOM_MAPPINGS_UPDATED" }
        assertThat(mapped["beforeState"].asText() to mapped["afterState"].asText()).isEqualTo("mappings=3" to "mappings=5; added=3; removed=1")

        // 대응이 그대로면 대응의 감사는 남지 않는다.
        val again = body(
            made.r,
            bom["lines"].map { kept(it["lineKey"].asText(), fields(it) + ("note" to "비고")) },
            links(bom).map { (target, source) -> toKey(target, source) },
        )
        assertThat(links(save(made.mbom, again)["bom"])).isEqualTo(links(bom))
        assertThat(get(scope, "/audit")["items"].count { it["action"].asText() == "MBOM_MAPPINGS_UPDATED" }).isEqualTo(1)

        // 본문에 다른 원본 개정을 담아도 쓰지 않는다.
        val other = mapOf("ebomRevisionId" to made.bomX.revisionId)
        assertThat(save(made.mbom, again + other + ("source" to other))["bom"]["source"]).isEqualTo(made.mbom["source"])

        // 두 원본을 합친 행에서 하나만 끊으면 나머지 대응은 남는다.
        val cut = save(made.mbom, again + ("mappings" to links(bom).dropLast(1).map { (target, source) -> toKey(target, source) }))["bom"]
        assertThat(links(cut)).isEqualTo(links(bom).dropLast(1))
        assertThat(cut["unmappedSourceLineKeys"].map { it.asText() }).containsExactly(made.e[2])
        assertThat(get(scope, "/audit")["items"].filter { it["action"].asText() == "MBOM_MAPPINGS_UPDATED" }.map { it["afterState"].asText() })
            .containsExactlyInAnyOrder("mappings=5; added=3; removed=1", "mappings=4; added=0; removed=1")
    }

    @Test
    fun `수량 차이와 원본 없음과 연결하지 않은 원본 행이 있어도 저장하고 발행하며 발행한 뒤에는 바꿀 수 없다`() {
        val made = Sample()
        val body = body(
            made.r,
            listOf(kept(made.m[0], line(made.x, made.bomX, "8", 1)), added("z", line(made.z, sortNo = 2))),
            listOf(toKey(made.m[0], made.e[0])),
        )

        val bom = save(made.mbom, body)["bom"]

        assertThat(bom["quantityComparisons"].map { listOf(it["state"].asText(), it["sourceTotal"].asText(), it["mbomTotal"].asText()) })
            .containsExactly(listOf("DIFFERENT", "9", "8"))
        assertThat(bom["unmappedLineKeys"].map { it.asText() }).containsExactly(keys(bom)[1])
        assertThat(bom["unmappedSourceLineKeys"].map { it.asText() }).containsExactly(made.e[1], made.e[2])

        val approvalId = submit(listOf("BOM" to made.mbom))
        assertUnchanged { put(made.mbom, made.unchanged()).expect(409, "INVALID_TRANSITION") }
        approve(approvalId)
        assertThat(get(scope, "/boms/${made.mbom.id}")["item"]["revision"]["state"].asText()).isEqualTo("RELEASED")
        assertUnchanged { put(made.mbom, made.unchanged()).expect(409, "INVALID_TRANSITION") }
    }

    @Test
    fun `대응을 모두 비우면 모든 행이 원본 없음이 되고 라인도 모두 지울 수 있다`() {
        val made = Sample()

        val open = save(made.mbom, made.unchanged() + ("mappings" to emptyList<Any>()))["bom"]
        assertThat(open["lineMappings"]).isEmpty()
        assertThat(open["quantityComparisons"]).isEmpty()
        assertThat(open["unmappedLineKeys"].map { it.asText() }).isEqualTo(made.m)
        assertThat(open["unmappedSourceLineKeys"].map { it.asText() }).isEqualTo(made.e)
        assertThat(links(save(made.mbom, made.unchanged())["bom"])).isEqualTo(made.m.zip(made.e))

        assertThat(save(made.mbom, body(made.r, emptyList(), emptyList()))["bom"]["lines"]).isEmpty()
    }

    @Test
    fun `원본 개정이나 요청에 없는 행과 잘못된 임시 ID는 400이고 아무것도 바뀌지 않는다`() {
        val made = Sample()
        val other = createMbom(made.bomX)
        // 원본의 새 초안에만 있는 행도 고정한 원본 개정의 행이 아니다.
        val next = revise(made.ebom, made.r)
        val draft = write(
            scope, "PUT", "/boms/${next.id}",
            mapOf("rootPartRevisionId" to made.r.revisionId, "lines" to listOf(line(made.y))), scope.editor,
        )
        val lines = listOf(kept(made.m[0], line(made.x, made.bomX, "9", 1)), added("n", line(made.y, sortNo = 2)))
        fun reject(field: String, code: String, lines: List<Map<String, Any?>>, vararg mappings: Map<String, Any?>) = assertUnchanged {
            val error = put(made.mbom, body(made.r, lines, mappings.toList())).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].map { it["field"].asText() to it["code"].asText() }).containsExactly(field to code)
        }

        val valid = toKey(made.m[0], made.e[0])
        listOf(keys(draft)[0], keys(made.bomX)[0], made.m[0], "없는 키", "").forEach {
            reject("mappings[1].sourceLineKey", "REFERENCE_NOT_FOUND", lines, valid, toNew("n", it))
        }
        // 다른 MBOM의 행, 원본의 행, 이번 저장에서 지우는 행.
        listOf(keys(other)[0], made.e[0], made.m[1]).forEach {
            reject("mappings[1].targetLineKey", "REFERENCE_NOT_FOUND", lines, valid, toKey(it, made.e[1]))
        }
        reject("mappings[0].clientLineId", "REFERENCE_NOT_FOUND", lines, toNew("m", made.e[0]))
        reject("mappings[2]", "DUPLICATE_VALUE", lines, valid, toNew("n", made.e[1]), toNew("n", made.e[1]))
        reject("mappings[0].targetLineKey", "REQUIRED", lines, mapOf("sourceLineKey" to made.e[0]))
        reject("mappings[0].targetLineKey", "INVALID_FORMAT", lines, valid + ("clientLineId" to "n"))
        reject("lines[2].lineKey", "REFERENCE_NOT_FOUND", lines + kept(keys(other)[0], line(made.y)), valid)
        reject("lines[2].lineKey", "DUPLICATE_VALUE", lines + kept(made.m[0], line(made.y)), valid)
        reject("lines[2].clientLineId", "DUPLICATE_VALUE", lines + added("n", line(made.y)), valid)
        reject("lines[2].clientLineId", "REQUIRED", lines + line(made.y), valid)
        reject("lines[2].clientLineId", "INVALID_FORMAT", lines + (kept(made.m[1], line(made.y)) + ("clientLineId" to "k")), valid)
        reject("lines[2].clientLineId", "INVALID_FORMAT", lines + added(" ", line(made.y)), valid)
        reject("lines[2].clientLineId", "INVALID_FORMAT", lines + added("a".repeat(37), line(made.y)), valid)
        reject("lines[2].quantity", "OUT_OF_RANGE", lines + added("q", line(made.y, quantity = "0")), valid)
    }

    @Test
    fun `소유자와 If-Match와 범위 판정은 일반 BOM 저장과 같다`() {
        val made = Sample()
        val path = "${scope.path}/boms/${made.mbom.id}/mbom"
        fun send(login: String?, version: Long?) = call("PUT", path, login, version, made.edited())
        fun sendPlain(login: String?, version: Long?) =
            call("PUT", "${scope.path}/boms/${made.bomX.id}", login, version, mapOf("rootPartRevisionId" to made.x.revisionId, "lines" to emptyList<Any>()))

        assertUnchanged {
            val attempts = listOf(
                scope.viewer to scope.version, scope.approver to scope.version, scope.editor2 to scope.version, scope.manager to scope.version,
                scope.outsider to scope.version, null to scope.version, scope.editor to scope.version - 1, scope.editor to null,
                scope.viewer to scope.version - 1,
            )
            attempts.forEach { (login, version) ->
                val (reply, plain) = send(login, version) to sendPlain(login, version)
                assertThat(reply.status).describedAs("$login $version").isEqualTo(plain.status).isGreaterThanOrEqualTo(400)
                assertThat(reply.json["code"]).describedAs("$login $version").isEqualTo(plain.json["code"])
            }
            send(scope.editor2, scope.version).expect(403)
            send(scope.editor, scope.version - 1).expect(409, "STALE_VERSION")
            // EBOM은 이 경로로 고칠 수 없다.
            val error = put(made.ebom, body(made.r, emptyList(), emptyList())).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() }).containsExactly("OUT_OF_RANGE" to "usage")
            put(UUID.randomUUID().toString(), made.edited()).expect(404, "NOT_FOUND")
        }
        val home = scope
        scope = newScope()
        put(made.mbom, made.edited()).expect(404, "NOT_FOUND")
        val foreign = part("F")
        scope = home
        put(made.mbom, body(made.r, listOf(added("f", line(foreign))), emptyList())).expect(404, "NOT_FOUND")
    }

    @Test
    fun `새 반복과 개정은 원본과 대응을 복사하고 이전 개정의 대응은 그대로다`() {
        val made = Sample()
        val first = save(made.mbom, made.edited())["bom"]

        val second = revise(made.mbom, made.r, "NEW_ITERATION")

        assertThat(second["revision"]["iteration"].asInt()).isEqualTo(2)
        COPIED.forEach { assertThat(second[it]).describedAs(it).isEqualTo(first[it]) }
        // 새 반복의 대응을 바꿔도 이전 반복은 그대로다.
        val changed = save(
            made.mbom,
            body(made.r, listOf(kept(keys(first)[0], line(made.x, made.bomX, "9", 1))), listOf(toKey(keys(first)[0], made.e[0]))),
        )["bom"]
        assertThat(links(changed)).containsExactly(keys(first)[0] to made.e[0])
        val old = get(scope, "/boms/${made.mbom.id}?revisionId=${first.revisionId}")["item"]
        COPIED.forEach { assertThat(old[it]).describedAs(it).isEqualTo(first[it]) }

        release(listOf("BOM" to changed))
        // 그 사이 원본의 새 개정이 발행돼도 새 개정은 처음 고정한 원본을 잇는다.
        release(listOf("BOM" to revise(made.ebom, made.r)), mapOf(made.ebom.id to made.ebom))
        val released = get(scope, "/boms/${made.mbom.id}")["item"]
        val third = revise(made.mbom, made.r)
        assertThat(third["revision"]["revisionLabel"].asText()).isEqualTo("B")
        assertThat(third["source"]["ebomRevisionId"].asText()).isEqualTo(made.ebom.revisionId)
        COPIED.forEach { assertThat(third[it]).describedAs(it).isEqualTo(released[it]) }
        save(made.mbom, body(made.r, emptyList(), emptyList()))
        val kept = get(scope, "/boms/${made.mbom.id}?revisionId=${released.revisionId}")["item"]
        COPIED.forEach { assertThat(kept[it]).describedAs(it).isEqualTo(released[it]) }
    }

    @Test
    fun `새 개정의 대응 복사가 실패하면 개정과 버전도 되돌아간다`() {
        val made = Sample()
        jdbc.execute("alter table pdm_mbom_line_map add constraint ck_test_reject check (mbom_revision_id = '${made.mbom.revisionId}' or ebom_revision_id <> '${made.ebom.revisionId}')")
        try {
            assertUnchanged {
                val body = mapOf("change" to "NEW_ITERATION", "rootPartRevisionId" to made.r.revisionId)
                val reply = call("POST", "${scope.path}/boms/${made.mbom.id}/revisions", scope.editor, scope.version, body)
                assertThat(reply.status).isGreaterThanOrEqualTo(400)
            }
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop constraint ck_test_reject")
        }
        revise(made.mbom, made.r, "NEW_ITERATION")
    }

    @Test
    fun `마지막 대응 저장이 실패하면 지운 대응과 라인과 감사와 버전이 모두 되돌아간다`() {
        val made = Sample()
        // 처음의 1대1 대응만 받아들인다. e3을 m2에 잇는 마지막 INSERT가 걸린다.
        jdbc.execute("alter table pdm_mbom_line_map add constraint ck_test_reject check (mbom_line_key <> '${made.m[1]}' or ebom_line_key <> '${made.e[2]}')")
        try {
            assertUnchanged { assertThat(put(made.mbom, made.edited()).status).isGreaterThanOrEqualTo(400) }
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop constraint ck_test_reject")
        }
        save(made.mbom, made.edited())
    }

    @Test
    fun `같은 버전으로 두 번 동시에 저장하면 한 건만 성공한다`() {
        val made = Sample()

        val replies = race({ put(made.mbom, made.edited()) }, { put(made.mbom, made.edited()) }).sortedBy { it.status }

        replies[0].expect(200)
        replies[1].expect(409, "STALE_VERSION")
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/boms/${made.mbom.id}")["item"]).isEqualTo(replies[0].json["result"]["bom"])
    }

    @Test
    fun `하위로 MBOM 초안과 발행된 EBOM은 고정하고 발행되지 않은 EBOM은 400이다`() {
        val made = Sample()
        val mbomX = createMbom(made.bomX)
        val w = part("W")
        val draftW = bom(w)

        val saved = save(made.mbom, body(made.r, listOf(added("a", line(made.x, mbomX)), added("b", line(made.x, made.bomX, sortNo = 2))), emptyList()))["bom"]
        assertThat(saved["lines"].map { it["childBomUsage"].asText() }).containsExactly("MBOM", "EBOM")

        assertUnchanged {
            val error = put(made.mbom, body(made.r, listOf(added("a", line(made.y)), added("w", line(w, draftW, sortNo = 2))), emptyList())).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].map { it["code"].asText() to it["field"].asText() })
                .containsExactly("COMPONENT_NOT_RELEASED" to "lines[1].childBomRevisionId")
        }
        // 다른 MBOM이 고정한 개정의 루트 개정은 바꿀 수 없다.
        release(listOf("PART" to w))
        val nextX = write(scope, "POST", "/parts/${made.x.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        assertUnchanged { put(mbomX, body(nextX, emptyList(), emptyList())).expect(409, "REFERENCE_IN_USE") }
    }

    @Test
    fun `MBOM끼리의 직접과 간접 순환은 409이고 같은 품목의 EBOM만으로는 순환이 아니다`() {
        val made = Sample()
        val mbomX = createMbom(made.bomX)

        // EBOM R이 X를 쓰지만, X의 MBOM이 고정하지 않고 R을 쓰는 것은 R의 MBOM이 X를 쓸 때만 순환이다.
        cyclic(mbomX, made.x, line(made.r), made.r)
        cyclic(mbomX, made.x, line(made.x), made.x)
        save(made.mbom, body(made.r, listOf(added("z", line(made.z))), emptyList()))
        cyclic(mbomX, made.x, line(made.r, made.ebom), made.r)
        save(mbomX, body(made.x, listOf(added("r", line(made.r))), emptyList()))
        cyclic(made.mbom, made.r, line(made.x), made.x)
    }

    @Test
    fun `이 MBOM을 고정한 상위 MBOM의 품목이 하위 EBOM 아래로 돌아오면 409다`() {
        val (t, p, m, e, leaf) = listOf("T", "P", "M", "E", "L").map(::part)
        val ebomT = bom(t)
        val ebomP = bom(p)
        val ebomM = bom(m)
        // E의 EBOM은 두 단 아래에서 T를 쓴다.
        val mid = part("MID")
        val ebomMid = bom(mid, line(t))
        val ebomE = bom(e, line(mid, ebomMid))
        release(listOf(t, p, m, e, leaf, mid).map { "PART" to it } + listOf(ebomT, ebomP, ebomM, ebomMid, ebomE).map { "BOM" to it })
        val (mbomT, mbomP, mbomM) = listOf(ebomT, ebomP, ebomM).map(::createMbom)
        save(mbomP, body(p, listOf(added("m", line(m, mbomM))), emptyList()))
        // 아직 T가 P를 쓰지 않으므로 순환이 아니다.
        save(mbomM, body(m, listOf(added("e", line(e, ebomE))), emptyList()))
        save(mbomM, body(m, emptyList(), emptyList()))
        save(mbomT, body(t, listOf(added("p", line(p, mbomP))), emptyList()))

        // T → P → M을 고정한 뒤에는 M 아래의 E가 T로 돌아온다. 고정하지 않은 E는 펼치지 않는다.
        assertUnchanged {
            val error = put(mbomM, body(m, listOf(added("l", line(leaf)), added("e", line(e, ebomE, sortNo = 2))), emptyList())).expect(409, "BOM_CYCLE")
            assertThat(error["violations"].map { listOf(it["code"].asText(), it["field"].asText(), it["entityId"].asText()) })
                .containsExactly(listOf("COMPONENT_CYCLE", "lines[1].childPartId", e.id))
        }
        save(mbomM, body(m, listOf(added("e", line(e))), emptyList()))

        // T의 새 반복이 P를 쓰지 않으면, 아무도 고정하지 않은 이전 반복은 막지 않는다.
        revise(mbomT, t, "NEW_ITERATION")
        save(mbomT, body(t, emptyList(), emptyList()))
        save(mbomM, body(m, listOf(added("e", line(e, ebomE))), emptyList()))
        // 이제 T가 다시 P를 고정하면 T 쪽 저장이 막힌다.
        cyclic(mbomT, t, line(p, mbomP), p)
    }

    private fun cyclic(mbom: JsonNode, root: JsonNode, line: Map<String, Any?>, child: JsonNode) = assertUnchanged {
        val error = put(mbom, body(root, listOf(added("c", line)), emptyList())).expect(409, "BOM_CYCLE")
        assertThat(error["violations"].map { listOf(it["code"].asText(), it["field"].asText(), it["entityId"].asText()) })
            .containsExactly(listOf("COMPONENT_CYCLE", "lines[0].childPartId", child.id))
    }

    private fun Sample.switchBody(target: JsonNode) = mapOf(
        "mbomRevisionId" to mbom.revisionId,
        "sourceEbomRevisionId" to ebom.revisionId,
        "targetEbomRevisionId" to target.revisionId,
        "acknowledgeLostLinks" to false,
    )

    private fun Sample.switch(body: Map<String, Any>, login: String = scope.editor, version: Long = scope.version) =
        call("POST", "${scope.path}/boms/${mbom.id}/source-revisions", login, version, body)

    @Test
    fun switchIdenticalRowsOnceAndKeepSplitMergeAndManufacturingOnly() {
        val made = Sample()
        val saved = save(made.mbom, made.edited())["bom"]
        release(listOf("BOM" to saved))
        val target = revise(made.ebom, made.r)
        release(listOf("BOM" to target), mapOf(made.ebom.id to made.ebom))
        val body = made.switchBody(target)
        val before = scope.version
        val replies = race({ made.switch(body) }, { made.switch(body) }).sortedBy { it.status }
        val next = replies.first().expect(201)["result"]
        replies.last().expect(409, "STALE_VERSION")
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(before + 1)
        assertThat(next["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(next.revisionId).isNotEqualTo(saved.revisionId)
        assertThat(next["source"]["ebomRevisionId"].asText()).isEqualTo(target.revisionId)
        assertThat(next["lines"]).isEqualTo(saved["lines"])
        assertThat(links(next)).containsExactlyInAnyOrderElementsOf(links(saved))
        val old = get(scope, "/boms/${saved.id}?revisionId=${saved.revisionId}")["item"]
        COPIED.forEach { assertThat(old[it]).isEqualTo(saved[it]) }
        assertUnchanged { made.switch(body).expect(409) }
    }

    @Test
    fun switchRequiresAcknowledgementForReplacementAndDeletionAndRollsBack() {
        val made = Sample()
        val saved = save(made.mbom, made.edited())["bom"]
        release(listOf("BOM" to saved))
        val target = revise(made.ebom, made.r)
        val body = made.switchBody(target)
        assertUnchanged { made.switch(body).expect(400) }
        write(scope, "PUT", "/boms/${target.id}", mapOf(
            "rootPartRevisionId" to made.r.revisionId,
            "lines" to listOf(
                kept(made.e[0], line(made.z, sortNo = 1)),
                kept(made.e[1], line(made.y, quantity = "8", sortNo = 2)),
                line(made.y, quantity = "3", sortNo = 3),
            ),
        ), scope.editor)
        release(listOf("BOM" to target), mapOf(made.ebom.id to made.ebom))
        val home = scope
        scope = newScope()
        val foreign = bom(part("F"), line(part("G")))
        scope = home
        val confirmed = body + ("acknowledgeLostLinks" to true)
        assertUnchanged {
            made.switch(body).expect(400)
            made.switch(confirmed, scope.viewer).expect(403)
            made.switch(confirmed, scope.editor2).expect(403)
            made.switch(confirmed, scope.outsider).expect(403)
            made.switch(confirmed, version = scope.version - 1).expect(409, "STALE_VERSION")
            made.switch(confirmed + ("targetEbomRevisionId" to foreign.revisionId)).expect(404)
            made.switch(confirmed + ("targetEbomRevisionId" to made.bomX.revisionId)).expect(400)
            made.switch(confirmed + ("targetEbomRevisionId" to made.ebom.revisionId)).expect(400)
            made.switch(confirmed + ("sourceEbomRevisionId" to target.revisionId)).expect(409)
        }
        jdbc.execute("alter table pdm_mbom_line_map add constraint ck_switch_reject check (ebom_revision_id <> '${target.revisionId}')")
        try {
            assertUnchanged { assertThat(made.switch(confirmed).status).isGreaterThanOrEqualTo(400) }
        } finally {
            jdbc.execute("alter table pdm_mbom_line_map drop constraint ck_switch_reject")
        }
        val next = made.switch(confirmed).expect(201)["result"]
        scope.version++
        assertThat(links(next)).containsExactly(made.m[1] to made.e[1])
        assertThat(next["lines"]).isEqualTo(saved["lines"])
        assertThat(next["unmappedSourceLineKeys"].size()).isEqualTo(2)
        val old = get(scope, "/boms/${saved.id}?revisionId=${saved.revisionId}")["item"]
        COPIED.forEach { assertThat(old[it]).isEqualTo(saved[it]) }
    }

    private fun Sample.targetWithLostLinks(): JsonNode {
        val target = revise(ebom, r)
        write(scope, "PUT", "/boms/${target.id}", mapOf(
            "rootPartRevisionId" to r.revisionId,
            "lines" to listOf(kept(e[1], line(y, quantity = "2", sortNo = 2))),
        ), scope.editor)
        release(listOf("BOM" to target), mapOf(ebom.id to ebom))
        return target
    }

    @Test
    fun ineligibleBasePrecedesMissingLossAcknowledgment() {
        val made = Sample()
        val body = made.switchBody(made.targetWithLostLinks())
        assertUnchanged { made.switch(body).expect(409, "INVALID_TRANSITION") }
        val approval = submit(listOf("BOM" to made.mbom))
        assertUnchanged { made.switch(body).expect(409, "INVALID_TRANSITION") }
        approve(approval)
        assertUnchanged {
            val error = made.switch(body).expect(400, "INVALID_INPUT")
            assertThat(error["violations"].single()["field"].asText()).isEqualTo("acknowledgeLostLinks")
        }
    }

    @Test
    fun staleBasePrecedesMissingLossAcknowledgment() {
        val made = Sample()
        release(listOf("BOM" to made.mbom))
        val body = made.switchBody(made.targetWithLostLinks())
        revise(made.mbom, made.r)
        assertUnchanged {
            made.switch(body, scope.viewer).expect(403)
            made.switch(body + ("targetEbomRevisionId" to UUID.randomUUID().toString())).expect(404)
            made.switch(body).expect(409, "STALE_VERSION")
        }
    }

    @Test
    fun ordinaryRevisionAndSwitchCompeteForOneVersion() {
        val made = Sample()
        val target = revise(made.ebom, made.r)
        release(listOf("BOM" to target), mapOf(made.ebom.id to made.ebom))
        val body = made.switchBody(target)
        assertUnchanged { made.switch(body).expect(409) }
        val approval = submit(listOf("BOM" to made.mbom))
        assertUnchanged { made.switch(body).expect(409) }
        approve(approval)
        val replies = race({ made.switch(body) }, {
            call("POST", "${scope.path}/boms/${made.mbom.id}/revisions", scope.editor, scope.version,
                mapOf("change" to "NEW_REVISION", "rootPartRevisionId" to made.r.revisionId))
        }).sortedBy { it.status }
        val winner = replies.first().expect(201)["result"]
        replies.last().expect(409, "STALE_VERSION")
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        assertThat(get(scope, "/boms/${made.mbom.id}")["item"]).isEqualTo(winner)
    }

    @Test
    fun switchRejectsDraftRootOnPinnedSource() = rejectDraftRoot(onSource = true)

    @Test
    fun switchRejectsDraftRootOnExactTargetDespiteLaterRelease() = rejectDraftRoot(onSource = false)

    private fun rejectDraftRoot(onSource: Boolean) {
        val made = Sample()
        release(listOf("BOM" to made.mbom))
        val target = revise(made.ebom, made.r)
        release(listOf("BOM" to target), mapOf(made.ebom.id to made.ebom))
        val latest = revise(target, made.r)
        release(listOf("BOM" to latest), mapOf(target.id to target))
        val draft = write(scope, "POST", "/parts/${made.r.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        assertThat(draft["revision"]["state"].asText()).isEqualTo("IN_WORK")
        val damaged = if (onSource) made.ebom else target
        assertThat(jdbc.update(
            "update pdm_bom_revision set root_part_revision_id = ? where id = ? and root_part_revision_id = ?",
            draft.revisionId, damaged.revisionId, made.r.revisionId,
        )).isEqualTo(1)

        val before = switchSnapshot()
        val reply = made.switch(made.switchBody(target))
        val after = switchSnapshot()
        assertThat(after).describedAs("switch returned HTTP %s", reply.status).isEqualTo(before)
        val error = reply.expect(400, "INVALID_INPUT")
        assertThat(error["violations"].single()["code"].asText()).isEqualTo("COMPONENT_NOT_RELEASED")
    }

    @Test
    fun switchRejectsReleasedTargetRootOwnedByAnotherPart() {
        val made = Sample()
        release(listOf("BOM" to made.mbom))
        val target = revise(made.ebom, made.r)
        release(listOf("BOM" to target), mapOf(made.ebom.id to made.ebom))
        val latest = revise(target, made.r)
        release(listOf("BOM" to latest), mapOf(target.id to target))
        assertThat(made.x.id).isNotEqualTo(made.r.id)
        // A direct foreign pin violates the composite FK. Keep it enforced and
        // misassign only the PDM projection of an otherwise unused released revision.
        val other = write(scope, "POST", "/parts/${made.x.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        release(listOf("PART" to other), mapOf(made.x.id to made.x))
        assertThat(jdbc.update(
            "update pdm_part_revision set part_id = ? where id = ? and part_id = ?",
            made.r.id, other.revisionId, made.x.id,
        )).isEqualTo(1)
        assertThat(jdbc.queryForObject(
            "select owner_id from core_revision where id = ? and lifecycle_state = 'RELEASED' and owner_type = 'PART'",
            String::class.java, other.revisionId,
        )).isEqualTo(made.x.id)
        val damaged = target
        assertThat(jdbc.update(
            "update pdm_bom_revision set root_part_revision_id = ? where id = ? and root_part_revision_id = ?",
            other.revisionId, damaged.revisionId, made.r.revisionId,
        )).isEqualTo(1)

        val before = switchSnapshot()
        val reply = made.switch(made.switchBody(target))
        val after = switchSnapshot()
        assertThat(after).describedAs("switch returned HTTP %s", reply.status).isEqualTo(before)
        println("misowned target root=${other.revisionId} owner=${made.x.id} expected=${made.r.id} HTTP=${reply.status} unchanged=${after == before}")
        reply.expect(404, "NOT_FOUND")
    }

    private fun switchSnapshot() = mapOf(
        "core_revision" to "id", "pdm_bom_revision" to "id", "pdm_bom_line" to "id",
        "pdm_mbom_source" to "mbom_revision_id", "pdm_mbom_line_map" to "mbom_revision_id, mbom_line_key, ebom_line_key",
        "pdm_scope" to "id", "core_audit_log" to "id",
    ).mapValues { (table, order) -> jdbc.queryForList("select * from $table order by $order") }

    @Test
    fun explicitNonLatestTargetWithDifferentRootRetainsManufacturingPinsAndOmissions() {
        val made = Sample()
        val saved = save(made.mbom, body(made.r,
            listOf(kept(made.m[0], line(made.x, made.bomX, "9", 1))),
            listOf(toKey(made.m[0], made.e[0])),
        ))["bom"]
        release(listOf("BOM" to saved))
        val root = write(scope, "POST", "/parts/${made.r.id}/revisions", mapOf("change" to "NEW_REVISION"), scope.editor, 201)
        val target = revise(made.ebom, root)
        release(listOf("PART" to root, "BOM" to target), mapOf(made.r.id to made.r, made.ebom.id to made.ebom))
        val latest = revise(target, root)
        release(listOf("BOM" to latest), mapOf(target.id to target))
        val diff = get(scope, "/boms/${saved.id}/source-diff?targetEbomRevisionId=${target.revisionId}")["item"]
        assertThat(diff["status"].asText()).isEqualTo("NO_CHANGE")
        assertThat(diff["sourceRootPartRevisionId"].asText()).isEqualTo(made.r.revisionId)
        assertThat(diff["targetRootPartRevisionId"].asText()).isEqualTo(root.revisionId)
        val reply = made.switch(made.switchBody(target)).expect(201)
        assertThat(reply["scopeVersion"].asLong()).isEqualTo(scope.version + 1)
        val next = reply["result"]
        assertThat(next["revision"]["state"].asText()).isEqualTo("IN_WORK")
        assertThat(next.revisionId).isNotEqualTo(saved.revisionId)
        assertThat(links(next)).isEqualTo(links(saved))
        scope.version++
        assertThat(jdbc.queryForObject("select version from pdm_scope where id = ?", Long::class.java, scope.id)).isEqualTo(scope.version)
        assertThat(get(scope, "/boms/${saved.id}")["item"]).isEqualTo(next)
        assertThat(jdbc.queryForObject(
            "select ebom_revision_id from pdm_mbom_source where mbom_revision_id = ?", String::class.java, saved.revisionId,
        )).isEqualTo(made.ebom.revisionId)
        assertThat(next["source"]["ebomRevisionId"].asText()).isEqualTo(target.revisionId)
        assertThat(root.revisionId).isNotEqualTo(made.r.revisionId)
        assertThat(saved["rootPartRevisionId"].asText()).isEqualTo(made.r.revisionId)
        println("root old=${made.r.revisionId} target=${root.revisionId} manufacturing=${next["rootPartRevisionId"]} part=${made.r.id} E2=${target.revisionId} E3=${latest.revisionId}")
        assertThat(next["rootPartRevisionId"]).isEqualTo(saved["rootPartRevisionId"])
        assertThat(next["lines"]).isEqualTo(saved["lines"])
        assertThat(next["unmappedSourceLineKeys"]).isEqualTo(saved["unmappedSourceLineKeys"])
        val log = jdbc.queryForList(
            "select after_state from core_audit_log where subject_id = ? and action = 'MBOM_SOURCE_REVISION_CREATED'",
            String::class.java, saved.id,
        )
        assertThat(log.single()).contains(target.revisionId, next.revisionId)
        release(listOf("BOM" to next), mapOf(saved.id to saved))
        val backward = made.switchBody(made.ebom) + mapOf(
            "mbomRevisionId" to next.revisionId, "sourceEbomRevisionId" to target.revisionId,
        )
        assertUnchanged { made.switch(backward).expect(400) }
    }

    private fun kept(lineKey: String, line: Map<String, Any?>) = line + ("lineKey" to lineKey)

    private fun added(clientLineId: String, line: Map<String, Any?>) = line + ("clientLineId" to clientLineId)

    private fun toKey(lineKey: String, sourceLineKey: String) = mapOf("targetLineKey" to lineKey, "sourceLineKey" to sourceLineKey)

    private fun toNew(clientLineId: String, sourceLineKey: String) = mapOf("clientLineId" to clientLineId, "sourceLineKey" to sourceLineKey)

    private fun body(root: JsonNode, lines: List<Map<String, Any?>>, mappings: List<Map<String, Any?>>): Map<String, Any?> =
        mapOf("rootPartRevisionId" to root.revisionId, "lines" to lines, "mappings" to mappings)

    /** 응답의 라인을 다시 보낼 요청 필드. */
    private fun fields(line: JsonNode): Map<String, Any?> =
        listOf("sortNo", "childPartId", "childPartRevisionId", "childBomRevisionId", "quantity", "unit", "note").associateWith { line[it] }

    private fun keys(bom: JsonNode): List<String> = bom["lines"].map { it["lineKey"].asText() }

    private fun links(bom: JsonNode) = bom["lineMappings"].map { it["lineKey"].asText() to it["sourceLineKey"].asText() }

    private fun put(mbom: JsonNode, body: Map<String, Any?>): PdmReply = put(mbom.id, body)

    private fun put(bomId: String, body: Map<String, Any?>): PdmReply = call("PUT", "${scope.path}/boms/$bomId/mbom", scope.editor, scope.version, body)

    private fun save(mbom: JsonNode, body: Map<String, Any?>): JsonNode = write(scope, "PUT", "/boms/${mbom.id}/mbom", body, scope.editor)

    /** [attempt]의 앞뒤로 BOM 관련 테이블의 내용과 감사와 버전이 같아야 한다. */
    private fun assertUnchanged(attempt: () -> Unit) {
        val before = state()
        attempt()
        assertThat(state()).isEqualTo(before)
    }

    private fun state(): List<Any?> = listOf(
        "pdm_bom_line" to "id", "pdm_mbom_source" to "mbom_revision_id", "pdm_mbom_line_map" to "mbom_revision_id, mbom_line_key, ebom_line_key",
        "pdm_bom_revision" to "id", "core_revision" to "id",
    ).map { (table, order) -> jdbc.queryForList("select * from $table order by $order").map { it.toString() } } +
        jdbc.queryForObject("select count(*) from core_audit_log", Int::class.java) + get(scope)["scopeVersion"].asLong()

    private fun createMbom(ebom: JsonNode): JsonNode =
        write(scope, "POST", "/boms/mbom", mapOf("sourceBomId" to ebom.id, "sourceRevisionId" to ebom.revisionId), scope.editor, 201)

    private fun revise(bom: JsonNode, root: JsonNode, change: String = "NEW_REVISION"): JsonNode =
        write(scope, "POST", "/boms/${bom.id}/revisions", mapOf("change" to change, "rootPartRevisionId" to root.revisionId), scope.editor, 201)

    private fun submit(targets: List<Pair<String, JsonNode>>, previous: Map<String, JsonNode> = emptyMap()): String {
        val items = targets.map { (type, target) ->
            mapOf("entityType" to type, "entityId" to target.id, "fromRevisionId" to previous[target.id]?.revisionId, "toRevisionId" to target.revisionId)
        }
        val id = write(scope, "POST", "/ecos", mapOf("number" to "ECO-${UUID.randomUUID().toString().take(8)}", "title" to "변경"), scope.editor, 201).id
        write(scope, "PUT", "/ecos/$id", mapOf("title" to "변경", "items" to items), scope.editor)
        return write(scope, "POST", "/ecos/$id/submit", mapOf("approverIds" to listOf(uid(scope.approver))), scope.editor)["lastApprovalId"].asText()
    }

    private fun approve(approvalId: String) {
        val decided = call("POST", "/approvals/$approvalId/approve", scope.approver, scope.version, emptyMap<String, Any>()).expect(200)
        scope.version = decided["projectVersion"].asLong()
    }

    /** [previous]는 대상 ID → 직전 발행본이다. */
    private fun release(targets: List<Pair<String, JsonNode>>, previous: Map<String, JsonNode> = emptyMap()) = approve(submit(targets, previous))

    private companion object {
        val COPIED = listOf("source", "lines", "lineMappings", "unmappedLineKeys", "unmappedSourceLineKeys", "quantityComparisons")
    }
}
