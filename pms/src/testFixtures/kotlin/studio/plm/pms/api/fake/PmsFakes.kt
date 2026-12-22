package studio.plm.pms.api.fake

import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.DeferredImportSelector
import org.springframework.context.annotation.Import
import org.springframework.core.type.AnnotationMetadata
import org.springframework.transaction.PlatformTransactionManager
import studio.plm.core.approval.ApprovalDecisionHandler
import studio.plm.core.approval.ApprovalEngine
import studio.plm.core.approval.ApprovalScopeProbe
import studio.plm.pms.api.GateAccess
import studio.plm.pms.api.ProjectAccess
import studio.plm.pms.api.QualityRead

/**
 * PMS 포트 fake를 명시적으로 켠다. 컴포넌트 스캔으로는 등록되지 않는다.
 *
 * 다른 모든 구성이 끝난 뒤 처리되므로 같은 포트의 실제 빈이 하나라도 있으면 그 fake만 빠진다.
 * it.project, it.quality, it.mysql, 전체 앱 테스트에서는 사용하지 않는다.
 */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@Import(PmsFakesImportSelector::class)
annotation class EnablePmsPortFakes

/** H1 프로브만 등록한다. 실제 빈을 쓰는 통합·MySQL 테스트에서도 단독으로 사용할 수 있다. */
@Target(AnnotationTarget.CLASS)
@Retention(AnnotationRetention.RUNTIME)
@Import(ApprovalScopeProbeConfiguration::class)
annotation class EnableApprovalScopeProbe

class PmsFakesImportSelector : DeferredImportSelector {
    override fun selectImports(importingClassMetadata: AnnotationMetadata): Array<String> =
        arrayOf(PmsPortFakesConfiguration::class.java.name, PmsDecisionFakeConfiguration::class.java.name)
}

@TestConfiguration(proxyBeanMethods = false)
class PmsPortFakesConfiguration {
    @Bean
    @ConditionalOnMissingBean(ProjectAccess::class)
    fun fakeProjectAccess() = FakeProjectAccess()

    @Bean
    @ConditionalOnMissingBean(GateAccess::class)
    fun fakeGateAccess() = FakeGateAccess()

    @Bean
    @ConditionalOnMissingBean(QualityRead::class)
    fun fakeQualityRead() = FakeQualityRead()
}

@TestConfiguration(proxyBeanMethods = false)
class PmsDecisionFakeConfiguration {
    @Bean
    @ConditionalOnMissingBean(ApprovalDecisionHandler::class)
    fun fakeApprovalDecisionHandler(projects: ProjectAccess, engine: ApprovalEngine, transactionManager: PlatformTransactionManager) =
        FakeApprovalDecisionHandler(projects, engine, transactionManager)
}

@TestConfiguration(proxyBeanMethods = false)
class ApprovalScopeProbeConfiguration {
    @Bean
    @ConditionalOnMissingBean(ApprovalScopeProbe::class)
    fun switchableApprovalScopeProbe() = SwitchableApprovalScopeProbe()
}
