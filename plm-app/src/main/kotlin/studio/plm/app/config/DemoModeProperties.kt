package studio.plm.app.config

import org.springframework.boot.context.properties.ConfigurationProperties

/**
 * 데모 스위치. 기본은 모두 꺼짐이며 local/test 프로파일만 PLM_DEMO, PLM_SEED를 연결한다.
 *
 * @property enabled X-Demo-User 헤더와 GET /demo/users를 연다.
 * @property seed enabled와 함께 켜졌을 때만 샘플을 넣는다.
 */
@ConfigurationProperties("plm.demo-mode")
data class DemoModeProperties(val enabled: Boolean = false, val seed: Boolean = false) {
    val seedActive: Boolean get() = enabled && seed
}
