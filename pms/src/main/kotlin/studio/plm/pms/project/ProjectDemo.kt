package studio.plm.pms.project

import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.user.UserService
import studio.plm.pms.api.*
import studio.plm.pms.wbs.DependencyCreate
import studio.plm.pms.wbs.TaskCreate
import studio.plm.pms.wbs.WbsService
import java.time.LocalDate

@Component
@Order(20)
class ProjectDemo(
    private val projects: ProjectRepository,
    private val service: ProjectService,
    private val users: UserService,
    private val wbs: WbsService,
) : DemoContributor {
    @Transactional(propagation = Propagation.MANDATORY)
    override fun seed() {
        val names = mapOf(DemoFixtures.PROJECT_MAIN to "전동 구동 모듈", DemoFixtures.PROJECT_PENDING to "센서 하우징")
        for ((code, name) in names) {
            if (projects.existsByCode(code)) continue
            val pm = checkNotNull(users.findActiveActor(DemoFixtures.PM))
            fun member(login: String, role: ProjectRole) = MemberInput(checkNotNull(users.findActiveActor(login)).userId, role)
            val engineer = member(DemoFixtures.ENGINEER, ProjectRole.MEMBER)
            val team = listOf(engineer, member(DemoFixtures.QA, ProjectRole.APPROVER),
                member(DemoFixtures.DIRECTOR, ProjectRole.APPROVER), member(DemoFixtures.VIEWER, ProjectRole.VIEWER))
            val start = LocalDate.parse("2026-12-01")
            val p = service.create(pm, ProjectCreate(code, name, start, LocalDate.parse("2027-06-30"), team))
            if (code == DemoFixtures.PROJECT_MAIN) {
                val a = wbs.create(p.id, pm, p.projectVersion, TaskCreate("요구사항 분석", 10, start, start.plusDays(11),
                    assigneeId = engineer.userId, progress = 100.toBigDecimal()))
                val b = wbs.create(p.id, pm, a.projectVersion, TaskCreate("시제품 제작", 20, start.plusDays(13),
                    LocalDate.parse("2027-01-15"), assigneeId = engineer.userId, weight = 3.toBigDecimal()))
                wbs.link(p.id, pm, b.projectVersion, DependencyCreate(a.result.id, b.result.id))
            }
        }
    }
}
