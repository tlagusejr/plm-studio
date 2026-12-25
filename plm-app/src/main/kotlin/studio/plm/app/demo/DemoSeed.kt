package studio.plm.app.demo

import org.slf4j.LoggerFactory
import org.springframework.beans.factory.ObjectProvider
import org.springframework.boot.ApplicationArguments
import org.springframework.boot.ApplicationRunner
import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import studio.plm.app.config.DemoModeProperties
import studio.plm.core.auth.AuthProperties
import studio.plm.core.auth.AuthService
import studio.plm.core.user.SystemRole
import studio.plm.core.user.UserService
import studio.plm.pdm.api.PdmDemoContributor
import studio.plm.pms.api.DemoContributor
import studio.plm.pms.api.DemoFixtures

/** 모든 기여자를 한 트랜잭션에서 순서대로 실행한다. 하나라도 실패하면 앞선 기여자까지 롤백된다. */
@Service
class DemoSeedService(
    private val contributors: ObjectProvider<DemoContributor>,
    private val pdmContributors: ObjectProvider<PdmDemoContributor>,
) {
    /** 사용자·PMS 시드 뒤에 PDM 시드를 실행한다. PDM 모듈이 없는 구성에서는 앞부분만 실행된다. */
    @Transactional
    fun seedAll() {
        contributors.orderedStream().forEach { it.seed() }
        pdmContributors.orderedStream().forEach { it.seed() }
    }
}

/** PLM_DEMO와 PLM_SEED가 모두 켜졌을 때만 기동 직후 한 번 실행한다. */
@Component
class DemoSeedRunner(private val demo: DemoModeProperties, private val seeds: DemoSeedService) : ApplicationRunner {
    private val log = LoggerFactory.getLogger(javaClass)

    override fun run(args: ApplicationArguments) {
        if (!demo.seedActive) return
        seeds.seedAll()
        log.info("데모 데이터 확인을 마쳤습니다.")
    }
}

/** 데모 계정 7개. 이미 있는 login은 건너뛰어 사용자가 고친 값을 유지한다. PLM_DEMO_PASSWORD가 주입된 경우에만 비밀번호 자격 증명을 시드한다. */
@Component
@Order(10)
class DemoUserSeedContributor(
    private val users: UserService,
    private val authProperties: AuthProperties,
    private val authService: AuthService,
) : DemoContributor {
    override fun seed() {
        val demoPassword = authProperties.demoPassword.takeIf { it.isNotBlank() }
        ACCOUNTS.forEach { (login, displayName, role) ->
            val user = users.findByLogin(login) ?: users.create(login, displayName, role)
            if (demoPassword != null) {
                authService.ensureCredentialIfAbsent(user.id, demoPassword, mustChangePassword = false)
            }
        }
    }

    private companion object {
        val ACCOUNTS = listOf(
            Triple(DemoFixtures.ADMIN, "시스템 관리자", SystemRole.ADMIN),
            Triple(DemoFixtures.PM, "박프로 PM", SystemRole.USER),
            Triple(DemoFixtures.ENGINEER, "김설계 엔지니어", SystemRole.USER),
            Triple(DemoFixtures.QA, "이품질 QA", SystemRole.USER),
            Triple(DemoFixtures.DIRECTOR, "최이사 개발총괄", SystemRole.USER),
            Triple(DemoFixtures.VIEWER, "정조회 열람자", SystemRole.USER),
            Triple(DemoFixtures.OUTSIDER, "한외부 비멤버", SystemRole.USER),
        )
    }
}
