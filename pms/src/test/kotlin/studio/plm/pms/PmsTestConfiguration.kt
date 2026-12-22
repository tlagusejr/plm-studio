package studio.plm.pms

import org.springframework.boot.SpringBootConfiguration
import org.springframework.boot.autoconfigure.EnableAutoConfiguration
import org.springframework.boot.autoconfigure.domain.EntityScan
import org.springframework.context.annotation.Import
import org.springframework.data.jpa.repository.config.EnableJpaRepositories
import studio.plm.core.CoreModuleConfiguration

/**
 * :pms 테스트 부트 구성(W1 소유). 실행 모듈에 의존하지 않는다.
 *
 * core 서비스와 core·pms의 엔티티·저장소만 올리고 pms 서비스는 스캔하지 않는다. 테스트는 대상 서비스를
 * `@Import`하고, 다른 워커의 포트는 `@EnablePmsPortFakes`로 채운다.
 *
 * ```
 * @DataJpaTest
 * @AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
 * @ContextConfiguration(classes = [PmsTestConfiguration::class])
 * @ActiveProfiles("test")
 * @EnablePmsPortFakes
 * @Import(대상Service::class)
 * ```
 */
@SpringBootConfiguration
@EnableAutoConfiguration
@EntityScan("studio.plm.core", "studio.plm.pms")
@EnableJpaRepositories("studio.plm.core", "studio.plm.pms")
@Import(CoreModuleConfiguration::class)
class PmsTestConfiguration
