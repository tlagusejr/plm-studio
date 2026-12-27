package studio.plm.it.numbering

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Import
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.numbering.NumberingDatePattern
import studio.plm.core.numbering.NumberingFormat
import studio.plm.core.numbering.NumberingService
import studio.plm.core.numbering.NumberingTarget
import studio.plm.core.testkit.FixedClockConfiguration
import studio.plm.core.testkit.MutableClock
import studio.plm.core.user.SystemRole
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.PdmReply
import java.time.Instant
import java.util.UUID
import javax.sql.DataSource

@PdmIntegrationTest
@Import(FixedClockConfiguration::class)
class NumberingHttpTest(
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val dataSource: DataSource,
    @Autowired private val clock: MutableClock,
    @Autowired private val numbering: NumberingService,
    @Autowired private val tx: TransactionTemplate,
) : PdmFixture() {
    private val base = "/admin/numbering-rules"
    private lateinit var admin: String
    private lateinit var scope: Scope

    @BeforeEach
    fun setup() {
        // 전역 규칙은 모든 범위에 적용되므로 앞선 테스트의 규칙을 끈다.
        jdbc.update("update core_numbering_rule set active = false, active_key = null")
        clock.set(FixedClockConfiguration.DEFAULT_INSTANT)
        admin = login(SystemRole.ADMIN)
        scope = newScope()
    }

    private fun body(target: String = "PART", scopeId: String? = scope.id, vararg over: Pair<String, Any?>): Map<String, Any?> =
        mapOf("targetType" to target, "scopeId" to scopeId, "prefix" to "P", "datePattern" to "NONE", "seqDigits" to 4, "separator" to "-") + over

    private fun create(target: String = "PART", scopeId: String? = scope.id, vararg over: Pair<String, Any?>): JsonNode =
        call("POST", base, admin, body = body(target, scopeId, *over)).expect(201)

    private fun put(rule: JsonNode, version: Long?, vararg over: Pair<String, Any?>, login: String = admin): PdmReply {
        val fields = listOf("targetType", "scopeId", "prefix", "datePattern", "seqDigits", "startValue", "separator", "active")
        return call("PUT", "$base/${rule["id"].asText()}", login, version, fields.associateWith { rule[it] } + over)
    }

    private fun next(target: String = "PART", login: String? = scope.editor, scopeId: Any? = scope.id): PdmReply =
        call("POST", "/numbering/next/$target", login, body = mapOf("scopeId" to scopeId))

    private fun number(target: String = "PART", on: Scope = scope): String =
        next(target, on.editor, on.id).expect(200)["number"].asText()

    private fun listed(id: String): JsonNode =
        call("GET", base, admin).expect(200)["items"].single { it["id"].asText() == id }

    private fun count(sql: String, vararg args: Any): Int = requireNotNull(jdbc.queryForObject(sql, Int::class.java, *args))

    private val JsonNode.id: String get() = this["id"].asText()

    @Test
    fun `규칙을 만들고 고치고 끄고 켜며 변경만 감사에 남는다`() {
        val rule = create()
        assertThat(rule["startValue"].asLong()).isOne()
        assertThat(rule["active"].asBoolean()).isTrue()
        assertThat(rule["version"].asLong()).isZero()
        assertThat(rule["nextNumber"].asText()).isEqualTo("P-0001")
        put(rule, 0).expect(200).also { assertThat(it["version"].asLong()).isZero() }

        val edited = put(rule, 0, "prefix" to "SECRET", "separator" to "_", "datePattern" to "yyyy").expect(200)
        assertThat(edited["version"].asLong()).isOne()
        assertThat(edited["nextNumber"].asText()).isEqualTo("SECRET_2026_0001")
        put(rule, 0).expect(409, "STALE_VERSION")
        val off = put(edited, 1, "active" to false).expect(200)
        next().expect(404, "NOT_FOUND")
        // 비활성 규칙도 형식을 고칠 수 있다.
        val offEdited = put(off, 2, "seqDigits" to 5).expect(200)
        put(offEdited, 3, "active" to true).expect(200)
        assertThat(number()).isEqualTo("SECRET_2026_00001")

        val audit = call("GET", "/admin/audit", admin).expect(200)["items"].filter { it["actorId"].asText() == uid(admin) }
        assertThat(audit.map { it["action"].asText() }).containsExactlyInAnyOrder(
            "NUMBERING_RULE_CREATED", "NUMBERING_RULE_UPDATED", "NUMBERING_RULE_DEACTIVATED", "NUMBERING_RULE_UPDATED", "NUMBERING_RULE_REACTIVATED",
        )
        assertThat(audit).allSatisfy {
            assertThat(it["subjectRef"]["entityType"].asText()).isEqualTo("NUMBERING_RULE")
            assertThat(it["subjectRef"]["entityId"].asText()).isEqualTo(rule.id)
            assertThat(it.toString()).doesNotContain("SECRET")
        }
    }

    @Test
    fun `감사 검색과 CSV에는 규칙 변경만 나오고 번호 발급과 입력한 값은 나오지 않는다`() {
        val rule = create(over = arrayOf("prefix" to "SECRET"))
        val edited = put(rule, 0, "prefix" to "HIDDEN").expect(200)
        val off = put(edited, 1, "active" to false).expect(200)
        put(off, 2, "active" to true).expect(200)
        val audits = count("select count(*) from core_audit_log")
        val issued = List(2) { number() }
        assertThat(issued).containsExactly("HIDDEN-0001", "HIDDEN-0002")
        assertThat(count("select count(*) from core_audit_log")).isEqualTo(audits)

        fun search(query: String) = call("GET", "/admin/audit/search?$query", admin).expect(200)["items"].toList()
        fun csv(query: String): String {
            val reply = call("GET", "/admin/audit/export.csv?$query", admin)
            assertThat(reply.status).isEqualTo(200)
            return String(reply.raw.contentAsByteArray, Charsets.UTF_8)
        }
        val header = "\uFEFFoccurredAt,actorId,action,scopeModule,scopeId,subjectModule,subjectType,subjectId,subjectRevisionId,beforeState,afterState,traceId,id\r\n"

        val changes = "actorId=${uid(admin)}&module=CORE"
        val items = search(changes)
        // 고정 시계라 기록 시각이 모두 같다. 이때 순서는 ID 역순이므로 행위는 순서 없이 비교한다.
        assertThat(items.map { it["action"].asText() }).containsExactlyInAnyOrder(
            "NUMBERING_RULE_CREATED", "NUMBERING_RULE_UPDATED", "NUMBERING_RULE_DEACTIVATED", "NUMBERING_RULE_REACTIVATED",
        )
        assertThat(items).allSatisfy {
            assertThat(it["scopeModule"].asText()).isEqualTo("CORE")
            assertThat(it["scopeId"].asText()).isEqualTo("NUMBERING")
            assertThat(it["subjectRef"]["entityType"].asText()).isEqualTo("NUMBERING_RULE")
            assertThat(it["subjectRef"]["entityId"].asText()).isEqualTo(rule.id)
            assertThat(it["beforeState"].isNull).isTrue()
            assertThat(it["afterState"].isNull).isTrue()
        }
        val file = csv(changes)
        assertThat(file).startsWith(header)
        val rows = file.removePrefix(header).removeSuffix("\r\n").split("\r\n").map { it.split(",") }
        assertThat(rows).isEqualTo(
            items.map {
                listOf(
                    it["occurredAt"].asText(), uid(admin), it["action"].asText(), "CORE", "NUMBERING", "CORE", "NUMBERING_RULE", rule.id,
                    "", "", "", it["traceId"].textValue().orEmpty(), it["id"].asText(),
                )
            },
        )
        assertThat(items.toString() + file).doesNotContain("SECRET", "HIDDEN")

        // 발급한 편집자로 찾아도 어느 모듈에도 기록이 없다.
        val issuer = "actorId=${uid(scope.editor)}"
        assertThat(search(issuer)).isEmpty()
        assertThat(csv(issuer)).isEqualTo(header)
    }

    @Test
    fun `규칙 관리는 ADMIN만 하고 인증과 권한을 본문보다 먼저 확인한다`() {
        val rule = create()
        for ((login, status) in listOf(null to 401, scope.manager to 403)) {
            call("GET", base, login).expect(status)
            call("POST", base, login, body = body(scopeId = UUID.randomUUID().toString())).expect(status)
            call("POST", base, login, body = emptyMap<String, Any>()).expect(status)
            call("PUT", "$base/${rule.id}", login, 0, emptyMap<String, Any>()).expect(status)
        }
        put(rule, null).expect(400, "INVALID_INPUT")
        call("PUT", "$base/${UUID.randomUUID()}", admin, 0, body()).expect(404, "NOT_FOUND")
        call("PUT", "$base/${rule.id.uppercase()}", admin, 0, body()).expect(404, "NOT_FOUND")
        call("POST", base, admin, body = body(scopeId = UUID.randomUUID().toString())).expect(404, "NOT_FOUND")
        call("POST", base, admin, body = body(scopeId = "없음")).expect(404, "NOT_FOUND")
    }

    @Test
    fun `잘못된 규칙은 저장하지 않고 400이다`() {
        val before = count("select count(*) from core_numbering_rule")
        val invalid = listOf(
            "targetType" to "part", "targetType" to null, "targetType" to 1, "scopeId" to 1,
            "prefix" to "", "prefix" to null, "prefix" to "p", "prefix" to "-P", "prefix" to "P/", "prefix" to "가", "prefix" to "P\n", "prefix" to "P".repeat(21),
            "datePattern" to "YYYY", "datePattern" to "yyMM", "datePattern" to null,
            "seqDigits" to 0, "seqDigits" to 10, "seqDigits" to 1.5, "seqDigits" to "4", "seqDigits" to null, "seqDigits" to 4_294_967_300L,
            "separator" to "/", "separator" to "--", "separator" to null, "separator" to " ",
            "startValue" to 0, "startValue" to -1, "startValue" to 10_000, "startValue" to 1.5, "active" to "true",
        )
        for (field in invalid) {
            val reply = call("POST", base, admin, body = body(over = arrayOf(field)))
            assertThat(reply.status).describedAs("$field ${reply.json}").isEqualTo(400)
            assertThat(reply.json["code"].asText()).isEqualTo("INVALID_INPUT")
        }
        assertThat(count("select count(*) from core_numbering_rule")).isEqualTo(before)

        val rule = create(over = arrayOf("startValue" to 9999))
        put(rule, 0, "seqDigits" to 3).expect(400, "INVALID_INPUT")
        put(rule, 0, "targetType" to "ECO").expect(400, "INVALID_INPUT")
        put(rule, 0, "scopeId" to null).expect(400, "INVALID_INPUT")
        assertThat(listed(rule.id)["version"].asLong()).isZero()
    }

    @Test
    fun `활성 규칙은 대상과 범위마다 하나이고 재활성 충돌은 아무것도 바꾸지 않는다`() {
        val first = create()
        call("POST", base, admin, body = body(over = arrayOf("prefix" to "Q"))).expect(409, "DUPLICATE")
        create("ECO")
        create(scopeId = null)
        call("POST", base, admin, body = body(scopeId = null)).expect(409, "DUPLICATE")
        assertThat(number()).isEqualTo("P-0001")

        val off = put(first, 0, "active" to false).expect(200)
        val second = create(over = arrayOf("prefix" to "Q"))
        val audits = count("select count(*) from core_audit_log where scope_id = 'NUMBERING'")
        put(off, 1, "active" to true, "prefix" to "R").expect(409, "DUPLICATE")
        val kept = listed(first.id)
        assertThat(kept["version"].asLong()).isOne()
        assertThat(kept["prefix"].asText()).isEqualTo("P")
        assertThat(kept["nextNumber"].asText()).isEqualTo("P-0002")
        assertThat(count("select count(*) from core_audit_log where scope_id = 'NUMBERING'")).isEqualTo(audits)
        assertThat(number()).isEqualTo("Q-0001")

        // 다시 켜면 이어서 발급한다.
        put(second, 0, "active" to false).expect(200)
        put(off, 1, "active" to true).expect(200)
        assertThat(number()).isEqualTo("P-0002")
    }

    @Test
    fun `발급은 인증 입력 범위 멤버 역할 규칙 순서로 확인하고 거절하면 순번을 쓰지 않는다`() {
        val unknown = UUID.randomUUID().toString()
        next(login = null, target = "NOPE").expect(401, "UNAUTHENTICATED")
        for (target in listOf("NOPE", "part", "BOM")) next(target, scope.outsider).expect(400, "INVALID_INPUT")
        for (bad in listOf(null, "", " ", 1)) next(login = scope.outsider, scopeId = bad).expect(400, "INVALID_INPUT")
        call("POST", "/numbering/next/PART", scope.editor).expect(400, "INVALID_INPUT")
        call("POST", "/numbering/next/PART", scope.editor, body = listOf(scope.id)).expect(400, "INVALID_INPUT")
        next(login = scope.outsider, scopeId = unknown).expect(404, "NOT_FOUND")
        next(scopeId = scope.id.uppercase()).expect(404, "NOT_FOUND")
        // 규칙이 없어도 권한을 먼저 답한다.
        for (login in listOf(scope.outsider, scope.viewer, scope.approver, admin)) next(login = login).expect(403, "FORBIDDEN")
        next().expect(404, "NOT_FOUND")

        val rule = create()
        for (login in listOf(scope.outsider, scope.viewer, scope.approver, admin)) next(login = login).expect(403, "FORBIDDEN")
        next("DOCUMENT").expect(404, "NOT_FOUND")
        assertThat(count("select count(*) from core_numbering_sequence where rule_id = ?", rule.id)).isZero()
        assertThat(next(login = scope.manager).expect(200)["number"].asText()).isEqualTo("P-0001")

        // 멤버로 편집 역할을 받은 ADMIN은 발급할 수 있다.
        write(scope, "PUT", "/members/${uid(admin)}", mapOf("role" to "EDITOR"), scope.manager)
        assertThat(next(login = admin).expect(200)["number"].asText()).isEqualTo("P-0002")
    }

    @Test
    fun `범위 규칙이 전역 규칙보다 먼저이고 전역 순번은 모든 범위가 함께 쓴다`() {
        val other = newScope()
        create(scopeId = null, over = arrayOf("prefix" to "ALL"))
        assertThat(number()).isEqualTo("ALL-0001")
        assertThat(number(on = other)).isEqualTo("ALL-0002")
        val own = create()
        assertThat(number()).isEqualTo("P-0001")
        assertThat(number(on = other)).isEqualTo("ALL-0003")
        put(own, 0, "active" to false).expect(200)
        assertThat(number()).isEqualTo("ALL-0004")
    }

    @Test
    fun `한국 자정에 날짜와 기간이 바뀌고 기간마다 시작값부터 발급한다`() {
        create("PART", over = arrayOf("datePattern" to "yyyyMMdd", "startValue" to 7))
        create("DOCUMENT", over = arrayOf("datePattern" to "yyyyMM", "separator" to ""))
        create("ECR", over = arrayOf("datePattern" to "yyyy"))
        create("ECO", over = arrayOf("datePattern" to "NONE"))
        fun all() = listOf("PART", "DOCUMENT", "ECR", "ECO").map { number(it) }

        clock.set(Instant.parse("2026-12-31T14:59:59.999999Z"))
        assertThat(all()).containsExactly("P-20261231-0007", "P2026120001", "P-2026-0001", "P-0001")
        assertThat(all()).containsExactly("P-20261231-0008", "P2026120002", "P-2026-0002", "P-0002")
        clock.set(Instant.parse("2026-12-31T15:00:00Z"))
        assertThat(call("GET", base, admin).expect(200)["businessDate"].asText()).isEqualTo("2027-01-01")
        assertThat(all()).containsExactly("P-20270101-0007", "P2027010001", "P-2027-0001", "P-0003")
    }

    @Test
    fun `처음 NONE을 쓰면 시작값에서 발급하고 다시 돌아오면 ALL의 다음 순번을 쓴다`() {
        clock.set(Instant.parse("2026-12-01T00:00:00Z"))
        val monthly = create(over = arrayOf("datePattern" to "yyyyMM", "startValue" to 7))
        assertThat(number()).isEqualTo("P-202612-0007")
        val first = put(monthly, 0, "datePattern" to "NONE", "prefix" to "P-202612").expect(200)
        assertThat(first["nextValues"].has("NONE")).isFalse()
        assertThat(first["nextNumber"].asText()).isEqualTo("P-202612-0007")
        assertThat(number()).isEqualTo("P-202612-0007")
        put(monthly, 1, "startValue" to 1).expect(200)
        assertThat(number()).isEqualTo("P-202612-0008")
        val resumed = put(first, 2, "startValue" to 1).expect(200)
        assertThat(resumed["nextValues"]["NONE"].asLong()).isEqualTo(8)
        assertThat(resumed["nextNumber"].asText()).isEqualTo("P-202612-0008")
        assertThat(number()).isEqualTo("P-202612-0008")
    }

    @Test
    fun `시작값은 하한만 올리고 이미 발급한 번호를 다시 주지 않는다`() {
        val rule = create(over = arrayOf("startValue" to 5))
        assertThat(listOf(number(), number())).containsExactly("P-0005", "P-0006")
        val lowered = put(rule, 0, "startValue" to 1).expect(200)
        assertThat(lowered["nextNumber"].asText()).isEqualTo("P-0007")
        assertThat(number()).isEqualTo("P-0007")
        val raised = put(rule, 1, "startValue" to 100).expect(200)
        assertThat(raised["nextNumber"].asText()).isEqualTo("P-0100")
        assertThat(number()).isEqualTo("P-0100")
        put(rule, 2, "startValue" to 1).expect(200)
        assertThat(number()).isEqualTo("P-0101")
        // 날짜 형식을 바꿨다가 되돌려도 이어서 발급한다.
        put(rule, 3, "startValue" to 1, "datePattern" to "yyyy").expect(200)
        assertThat(number()).isEqualTo("P-2026-0001")
        val back = put(rule, 4, "startValue" to 1).expect(200)
        assertThat(back["nextValues"]["yyyy"].asLong()).isEqualTo(2)
        assertThat(number()).isEqualTo("P-0102")
    }

    @Test
    fun `순번이 자릿수를 넘으면 409이고 순번을 되돌리거나 늘리지 않는다`() {
        val rule = create(over = arrayOf("seqDigits" to 1, "startValue" to 9))
        assertThat(number()).isEqualTo("P-9")
        repeat(2) { next().expect(409, "INVALID_TRANSITION") }
        assertThat(count("select next_value from core_numbering_sequence where rule_id = ?", rule.id)).isEqualTo(10)
        assertThat(listed(rule.id)["nextNumber"].isNull).isTrue()
        val widened = put(rule, 0, "seqDigits" to 2).expect(200)
        assertThat(number()).isEqualTo("P-10")
        // 다시 줄이면 저장은 되지만 이 기간에는 발급하지 않는다.
        put(widened, 1, "seqDigits" to 1).expect(200).also { assertThat(it["nextNumber"].isNull).isTrue() }
        next().expect(409, "INVALID_TRANSITION")
    }

    @Test
    fun `완성된 번호는 64자이고 ECO는 60자까지다`() {
        NumberingFormat.requireNumber(NumberingTarget.ECO, "A".repeat(60))
        NumberingFormat.requireNumber(NumberingTarget.PART, "A".repeat(64))
        for ((target, length) in listOf(NumberingTarget.ECO to 61, NumberingTarget.PART to 65)) {
            assertThatThrownBy { NumberingFormat.requireNumber(target, "A".repeat(length)) }
                .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT) }
        }
        // 규칙이 만들 수 있는 가장 긴 번호도 ECO 상한 안이다.
        val longest = create("ECO", over = arrayOf("prefix" to "E".repeat(20), "datePattern" to "yyyyMMdd", "seqDigits" to 9))
        assertThat(longest["nextNumber"].asText()).hasSize(39)
        assertThat(NumberingDatePattern.entries.map { it.name }).containsExactly("NONE", "yyyy", "yyyyMM", "yyyyMMdd")
    }

    @Test
    fun `발급은 규칙 잠금으로 시작하고 범위 버전과 감사를 바꾸지 않는다`() {
        create()
        val version = scope.version
        val audits = count("select count(*) from core_audit_log")
        repeat(2) {
            val captured = sql.capture { number() }
            // 규칙 잠금, 순번 조회, 순번 저장이 한 트랜잭션이고 그 앞에는 채번 표를 잠그거나 순번을 읽지 않는다.
            val issue = captured.transactions().last()
            assertThat(issue).describedAs(captured.toString()).hasSize(3)
            assertThat(issue[0].isForUpdate && issue[0].touches("core_numbering_rule")).isTrue()
            assertThat(issue[1].isSelect && !issue[1].isForUpdate && issue[1].touches("core_numbering_sequence")).isTrue()
            assertThat((issue[2].isInsert || issue[2].isUpdate) && issue[2].touches("core_numbering_sequence")).isTrue()
            assertThat(captured.statements.count { it.isForUpdate }).isOne()
            assertThat(captured.statements.count { it.touches("core_numbering_sequence") }).isEqualTo(2)
        }
        assertThat(call("GET", scope.path, scope.viewer).expect(200)["scopeVersion"].asLong()).isEqualTo(version)
        assertThat(count("select count(*) from core_audit_log")).isEqualTo(audits)
    }

    @Test
    fun `잠금 충돌로 롤백하면 순번을 쓰지 않고 바깥 트랜잭션에서는 발급하지 않는다`() {
        val rule = create()
        dataSource.connection.use { holder ->
            holder.autoCommit = false
            try {
                holder.prepareStatement("select id from core_numbering_rule where id = ? for update").use {
                    it.setString(1, rule.id)
                    it.executeQuery().use { rows -> assertThat(rows.next()).isTrue() }
                }
                next().expect(409, "LOCK_CONFLICT")
            } finally {
                holder.rollback()
            }
        }
        assertThat(count("select count(*) from core_numbering_sequence where rule_id = ?", rule.id)).isZero()
        assertThatThrownBy { tx.execute { numbering.issue(NumberingTarget.PART, scope.id) } }.isInstanceOf(IllegalStateException::class.java)
        assertThat(number()).isEqualTo("P-0001")
    }

    @Test
    fun `발급한 번호로 네 유형을 만들고 직접 입력한 번호와 겹치면 다시 발급받는다`() {
        write(scope, "POST", "/parts", mapOf("number" to "P-2000", "name" to "기존", "unit" to "kg"), status = 201)
        create(over = arrayOf("startValue" to 2001))
        for (target in listOf("DOCUMENT", "ECR", "ECO")) create(target, over = arrayOf("prefix" to target, "datePattern" to "yyyyMM"))
        fun made(suffix: String, vararg fields: Pair<String, Any?>) = write(scope, "POST", suffix, mapOf(*fields), status = 201)["number"].asText()

        assertThat(made("/parts", "number" to number(), "name" to "새 품목", "unit" to "kg")).isEqualTo("P-2001")
        assertThat(made("/documents", "number" to number("DOCUMENT"), "title" to "문서")).isEqualTo("DOCUMENT-202612-0001")
        assertThat(made("/ecrs", "number" to number("ECR"), "title" to "요청", "reason" to "사유")).isEqualTo("ECR-202612-0001")
        assertThat(made("/ecos", "number" to number("ECO"), "title" to "변경")).isEqualTo("ECO-202612-0001")

        made("/parts", "number" to "P-2002", "name" to "직접 입력", "unit" to "EA")
        val taken = number()
        call("POST", "${scope.path}/parts", scope.editor, scope.version, mapOf("number" to taken, "name" to "겹침", "unit" to "EA")).expect(409, "DUPLICATE")
        assertThat(made("/parts", "number" to number(), "name" to "겹침", "unit" to "EA")).isEqualTo("P-2003")
    }
}
