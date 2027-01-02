package studio.plm.it.pdm

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import studio.plm.PlmStudioApplication
import studio.plm.pdm.api.PdmDemoFixtures

/** 없는 범위 코드를 적은 선택 정책은 기동을 막지 않고 경고로만 알린다. */
@ExtendWith(OutputCaptureExtension::class)
class PdmPolicyStartupTest {
    @Test
    fun `정책 설정에 적힌 없는 범위 코드를 기동할 때 설정마다 한 번 경고한다`(output: CapturedOutput) {
        SpringApplicationBuilder(PlmStudioApplication::class.java).profiles("test").run(
            "--server.port=0", "--PLM_DEMO=true", "--PLM_SEED=true",
            // 데모 범위는 기동 중에 시드가 만든다.
            "--PLM_PDM_REQUIRED_FILE_SCOPES=${PdmDemoFixtures.SCOPE_MAIN},plant-o1,PLANT-O1",
            "--PLM_PDM_CHECKOUT_RECOVERY_SCOPES=*,PLANT-O1,PLANT-O2",
        ).use { assertThat(it.isActive).isTrue() }

        val warnings = output.all.lines().filter { "WARN" in it && "plm.pdm.policy." in it }
        assertThat(warnings).hasSize(3)
        listOf("required-file-scopes" to "PLANT-O1", "checkout-recovery-scopes" to "PLANT-O1", "checkout-recovery-scopes" to "PLANT-O2")
            .forEach { (setting, code) -> assertThat(warnings.filter { "plm.pdm.policy.$setting" in it && "code=$code" in it }).hasSize(1) }
    }
}
