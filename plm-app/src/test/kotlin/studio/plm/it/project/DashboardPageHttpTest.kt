package studio.plm.it.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import studio.plm.PlmStudioApplication
import studio.plm.core.testkit.SqlCaptureConfiguration
import studio.plm.core.user.SystemRole
import studio.plm.pms.api.fake.EnableApprovalScopeProbe
import java.util.UUID

/** 프로젝트 표만 나눈 대시보드. 집계와 바로가기는 쪽과 관계없이 전체 목록에서 구한 값과 같다. */
@SpringBootTest(classes = [PlmStudioApplication::class], properties = ["plm.demo-mode.enabled=true"])
@ActiveProfiles("test")
@AutoConfigureMockMvc
@EnableApprovalScopeProbe
@Import(GateObserver::class, SqlCaptureConfiguration::class)
class DashboardPageHttpTest : ProjectFixture() {
    @Test fun aggregatesAndDrillDownsCoverEveryPage() {
        repeat(4) { newProject() }
        val order = get("/dashboard")["projects"].map { it["id"].asText() }
        // 지연과 차단은 코드 순서로 마지막 두 프로젝트에만 둔다.
        open(order[3])
        block().expect(201)
        open(order[4])
        val late = task()
        task()
        jdbc.update("update pms_task set start_date = '2020-01-01', end_date = '2020-01-02' where project_id = ?", id)
        jdbc.update("update pms_task set progress = 10000 where id = ?", late)
        // 취소한 프로젝트의 지연은 세지 않는다.
        open(order[0])
        task()
        jdbc.update("update pms_task set start_date = '2020-01-01', end_date = '2020-01-02' where project_id = ?", id)
        jdbc.update("update pms_project set status = 'CANCELLED' where id = ?", id)

        val full = get("/dashboard")
        val pages = (0..2).map { get("/dashboard?page=$it&size=2") }
        assertThat(pages.flatMap { it["projects"].toList() }).isEqualTo(full["projects"].toList())
        pages.forEach { page ->
            listOf("activeCount", "overdueTaskCount", "blockingCount", "pendingMyCount").forEach {
                assertThat(page[it]).describedAs(it).isEqualTo(full[it])
            }
            assertThat(page["activeCount"].asInt()).isEqualTo(4)
            assertThat(page["overdueTaskCount"].asInt()).isEqualTo(1)
            assertThat(page["blockingCount"].asInt()).isEqualTo(1)
            assertThat(page["totalProjects"].asLong()).isEqualTo(5)
            assertThat(page["totalPages"].asInt()).isEqualTo(3)
            assertThat(page["firstBlockingProjectId"].asText()).isEqualTo(order[3])
            assertThat(page["firstOverdueProjectId"].asText()).isEqualTo(order[4])
        }
        assertThat(full.fieldNames().asSequence().toList())
            .containsExactlyInAnyOrder("activeCount", "overdueTaskCount", "blockingCount", "pendingMyCount", "projects")
    }

    @Test fun onlyReadableProjectsAreCounted() {
        val hidden = get("/dashboard?page=0", outsider)
        assertThat(hidden["totalProjects"].asLong()).isZero()
        assertThat(hidden["projects"]).isEmpty()
        assertThat(hidden["firstOverdueProjectId"].isNull).isTrue()
        assertThat(hidden["firstBlockingProjectId"].isNull).isTrue()

        val admin = users.create(UUID.randomUUID().toString(), "관리자", SystemRole.ADMIN).login
        val all = get("/dashboard?page=0&size=1", admin)
        val full = get("/dashboard", admin)
        assertThat(all["totalProjects"].asInt()).isEqualTo(full["projects"].size())
        assertThat(all["projects"].single()).isEqualTo(full["projects"][0])
        assertThat(all["projects"].single()["myRole"].isNull).isTrue()
    }

    @Test fun invalidPagesAreRejected() {
        listOf("page=-1", "page=1000001", "page=0&size=0", "page=0&size=201", "page=x").forEach {
            assertThat(call("GET", "/dashboard?$it", pm, null).expect(400)["code"].asText()).isEqualTo("INVALID_INPUT")
        }
        call("GET", "/dashboard?page=0", null, null).expect(401)
    }

    /** 이후의 쓰기 대상을 [projectId]로 바꾼다. */
    private fun open(projectId: String) {
        id = projectId
        version = get(path)["projectVersion"].asLong()
        gate = get("$path/gates")["items"][0]["id"].asText()
    }
}
