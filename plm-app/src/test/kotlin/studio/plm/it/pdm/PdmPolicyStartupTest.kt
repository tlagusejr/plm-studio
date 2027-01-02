package studio.plm.it.pdm

import org.aopalliance.intercept.MethodInterceptor
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.springframework.aop.framework.ProxyFactory
import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.transaction.CannotCreateTransactionException
import studio.plm.PlmStudioApplication
import studio.plm.pdm.api.PdmDemoFixtures
import studio.plm.pdm.shared.PdmScopeRepository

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

    @Test
    fun `범위를 조회하지 못해도 확인하지 못했다고 한 번만 경고하고 기동한다`(output: CapturedOutput) {
        SpringApplicationBuilder(PlmStudioApplication::class.java).profiles("test")
            .initializers({ it.beanFactory.addBeanPostProcessor(FailingScopeLookup) })
            .run("--server.port=0", "--PLM_PDM_REQUIRED_FILE_SCOPES=PLANT-O1,PLANT-O2", "--PLM_PDM_CHECKOUT_RECOVERY_SCOPES=PLANT-O1")
            .use { assertThat(it.isActive).isTrue() }

        val warnings = output.all.lines().filter { "WARN" in it && "plm.pdm.policy" in it }
        assertThat(warnings).hasSize(1)
        assertThat(warnings.single()).contains("확인하지 못했습니다", "error=CannotCreateTransactionException")
        assertThat(output.all).doesNotContain(SECRET)
    }

    /** 범위 코드 조회만 연결 오류로 실패시킨다. */
    private object FailingScopeLookup : BeanPostProcessor {
        override fun postProcessAfterInitialization(bean: Any, beanName: String): Any {
            if (bean !is PdmScopeRepository) return bean
            return ProxyFactory(bean).apply {
                addAdvice(MethodInterceptor {
                    if (it.method.name == "existsByCode") throw CannotCreateTransactionException(SECRET)
                    it.proceed()
                })
            }.proxy
        }
    }

    private companion object {
        const val SECRET = "jdbc:mysql://db.example/plm select code from pdm_scope"
    }
}
