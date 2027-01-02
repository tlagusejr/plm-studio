package studio.plm.pdm.shared

import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.ComponentScan
import org.springframework.context.annotation.Configuration

/**
 * PDM 공통 조립 단위. 앱은 컴포넌트 스캔으로, 슬라이스 테스트는 `@Import(PdmModuleConfiguration::class)`로 쓴다.
 *
 * 기능 패키지(part, bom, vault, change)는 여기서 스캔하지 않는다. 기능이 없어도 공통 부분만으로 기동한다.
 */
@Configuration
@ComponentScan("studio.plm.pdm.shared")
@EnableConfigurationProperties(PdmVaultProperties::class, PdmPolicyProperties::class)
class PdmModuleConfiguration

/**
 * 로컬 전용 문서 저장소 설정(B가 소비). 기본은 꺼짐이고 local/test 프로파일에서만 켤 수 있다(StartupSafetyGuard).
 *
 * @property root 저장 루트. 켜져 있으면 필수이며 응답·로그에 노출하지 않는다.
 * @property maxFileBytes 업로드 한 건의 상한. 서블릿 multipart 상한과 같은 값을 쓴다.
 */
@ConfigurationProperties("plm.pdm.vault")
data class PdmVaultProperties(val enabled: Boolean = false, val root: String = "", val maxFileBytes: Long = 20L * 1024 * 1024)
