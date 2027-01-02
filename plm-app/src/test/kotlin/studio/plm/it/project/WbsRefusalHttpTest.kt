package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import studio.plm.pms.api.fake.EnablePmsPortFakes
import java.util.UUID

/** WBS와 멤버 규칙의 거절. 위반 코드를 확인하고, 거절한 요청이 버전·데이터·감사를 바꾸지 않는지 본다. */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnablePmsPortFakes
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class WbsRefusalHttpTest : ProjectFixture() {
    @Test
    fun `진행 중인 작업은 그룹으로 바꿀 수 없다`() {
        val working = task("진행 중")
        val other = task("다른 작업")
        write("$path/tasks/$working", mapOf("progress" to 30), 200, "PATCH")

        refused(409, "INVALID_TRANSITION", Refusal("NOT_A_LEAF", entityId = working), "POST", "$path/tasks", body("parentId" to working))
        refused(409, "INVALID_TRANSITION", Refusal("NOT_A_LEAF", entityId = working), "PATCH", "$path/tasks/$other", mapOf("parentId" to working))
        assertThat(get("$path/wbs")["tasks"].single { it["id"].asText() == working }["progress"].asDouble()).isEqualTo(30.0)
    }

    @Test
    fun `그룹의 일정과 진척률은 직접 바꿀 수 없다`() {
        val group = task("그룹")
        task("하위", parent = group)
        listOf("startDate" to "2027-01-02", "endDate" to "2027-01-09", "progress" to 10).forEach { (field, value) ->
            refused(400, "INVALID_INPUT", Refusal("DERIVED_FIELD_READ_ONLY", "progress"), "PATCH", "$path/tasks/$group", mapOf(field to value))
        }
        write("$path/tasks/$group", mapOf("title" to "이름은 바꿀 수 있다"), 200, "PATCH")
    }

    @Test
    fun `하위 작업이 있으면 지울 수 없다`() {
        val group = task("그룹")
        val child = task("하위", parent = group)
        refused(409, "REFERENCE_IN_USE", Refusal("TASK_HAS_CHILDREN", entityId = group), "DELETE", "$path/tasks/$group")
        write("$path/tasks/$child", emptyMap<String, String>(), 200, "DELETE")
        write("$path/tasks/$group", emptyMap<String, String>(), 200, "DELETE")
    }

    @Test
    fun `의존선이 있으면 선행과 후행 모두 지울 수 없다`() {
        val (before, after) = linked()
        listOf(before, after).forEach {
            refused(409, "REFERENCE_IN_USE", Refusal("TASK_HAS_DEPENDENCIES", entityId = it), "DELETE", "$path/tasks/$it")
        }
    }

    @Test
    fun `의존선은 리프끼리만 잇고 이어진 리프는 그룹이 될 수 없다`() {
        val group = task("그룹")
        task("하위", parent = group)
        val (before, after) = linked()
        listOf(group to after, before to group).forEach { (from, to) ->
            refused(
                409, "FS_CONFLICT", Refusal("NOT_A_LEAF", entityId = group),
                "POST", "$path/dependencies", mapOf("predecessorId" to from, "successorId" to to),
            )
        }
        refused(409, "FS_CONFLICT", Refusal("NOT_A_LEAF", entityId = before), "POST", "$path/tasks", body("parentId" to before))
    }

    @Test
    fun `작업 값의 범위를 생성과 수정에서 똑같이 확인한다`() {
        val existing = task("기존")
        val cases = listOf(
            mapOf("title" to " ") to Refusal("OUT_OF_RANGE", "title"),
            mapOf("title" to "가".repeat(201)) to Refusal("OUT_OF_RANGE", "title"),
            mapOf("sortNo" to -1) to Refusal("OUT_OF_RANGE", "sortNo"),
            mapOf("weight" to 0) to Refusal("OUT_OF_RANGE", "weight"),
            mapOf("weight" to 0.001) to Refusal("OUT_OF_RANGE", "weight"),
            mapOf("weight" to 100_000_000) to Refusal("OUT_OF_RANGE", "weight"),
            mapOf("progress" to -1) to Refusal("OUT_OF_RANGE", "progress"),
            mapOf("progress" to 100.01) to Refusal("OUT_OF_RANGE", "progress"),
            mapOf("progress" to 0.001) to Refusal("OUT_OF_RANGE", "progress"),
            mapOf("startDate" to "2027-01-11", "endDate" to "2027-01-10") to Refusal("INVALID_DATE_RANGE", "endDate"),
            mapOf("startDate" to "2026-12-31") to Refusal("TASK_OUT_OF_RANGE", "startDate"),
            mapOf("endDate" to "2028-01-01") to Refusal("TASK_OUT_OF_RANGE", "startDate"),
        )
        cases.forEach { (values, refusal) ->
            refused(400, "INVALID_INPUT", refusal, "POST", "$path/tasks", body(*values.toList().toTypedArray()))
            refused(400, "INVALID_INPUT", refusal, "PATCH", "$path/tasks/$existing", values)
        }

        val edges = mapOf("title" to "가".repeat(200), "sortNo" to 0, "startDate" to "2027-01-01", "endDate" to "2027-12-31", "progress" to 100)
        write("$path/tasks", edges + ("weight" to 0.01))
        write("$path/tasks/$existing", edges + ("weight" to 99_999_999.99), 200, "PATCH")
    }

    @Test
    fun `멤버가 아닌 담당자는 assigneeId 위반으로 알린다`() {
        val existing = task("기존")
        listOf(uid(outsider), UUID.randomUUID().toString()).forEach { stranger ->
            val refusal = Refusal("REFERENCE_NOT_FOUND", "assigneeId")
            refused(400, "INVALID_INPUT", refusal, "POST", "$path/tasks", body("assigneeId" to stranger))
            refused(400, "INVALID_INPUT", refusal, "PATCH", "$path/tasks/$existing", mapOf("assigneeId" to stranger))
        }
    }

    /** 산출물이나 티켓, 결재가 없는 사람이라 작업 규칙만 이 거절을 만든다. */
    @Test
    fun `작업만 맡은 멤버도 해제하거나 역할을 바꿀 수 없다`() {
        val assigned = task("담당 작업")
        val member = "$path/members/${uid(engineer)}"
        val refusal = Refusal("MEMBER_HAS_TASKS", entityId = uid(engineer))
        refused(409, "REFERENCE_IN_USE", refusal, "DELETE", member)
        refused(409, "REFERENCE_IN_USE", refusal, "PUT", member, mapOf("role" to "VIEWER"))

        write("$path/tasks/$assigned", mapOf("assigneeId" to null), 200, "PATCH")
        write(member, mapOf("role" to "VIEWER"), 200, "PUT")
        write(member, emptyMap<String, String>(), 200, "DELETE")
    }

    private data class Refusal(val code: String, val field: String? = null, val entityId: String? = null)

    private fun refused(status: Int, code: String, refusal: Refusal, method: String, url: String, body: Any? = null) {
        val before = stored()
        val error = call(method, url, body = body).expect(status)
        val request = "$method $url $body"
        assertThat(error["code"].asText()).describedAs(request).isEqualTo(code)
        assertThat(error["violations"].map { Refusal(it["code"].asText(), it.path("field").textValue(), it.path("entityId").textValue()) })
            .describedAs(request).containsExactly(refusal)
        assertThat(stored()).describedAs(request).isEqualTo(before)
        assertThat(get(path)["projectVersion"].asLong()).describedAs(request).isEqualTo(version)
    }

    /** 프로젝트에 저장된 값과 감사 전부. 프로젝트 행에는 버전이 들어 있다. */
    private fun stored() = listOf(
        jdbc.queryForList("select * from pms_project where id = ?", id),
        jdbc.queryForList("select * from pms_task where project_id = ? order by id", id),
        jdbc.queryForList("select * from pms_task_fs where project_id = ? order by id", id),
        jdbc.queryForList("select * from pms_project_member where project_id = ? order by id", id),
        jdbc.queryForList("select * from core_audit_log where scope_id = ? order by id", id),
    )

    private fun body(vararg changes: Pair<String, Any?>) =
        mapOf<String, Any?>("title" to "작업", "sortNo" to 1, "startDate" to "2027-01-01", "endDate" to "2027-01-10") + changes

    /** 의존선으로 이은 선행과 후행. */
    private fun linked(): Pair<String, String> {
        val before = task("선행")
        val after = write("$path/tasks", body("title" to "후행", "startDate" to "2027-01-11", "endDate" to "2027-01-15"))["id"].asText()
        write("$path/dependencies", mapOf("predecessorId" to before, "successorId" to after))
        return before to after
    }
}
