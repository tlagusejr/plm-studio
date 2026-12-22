package studio.plm

import com.tngtech.archunit.core.domain.JavaClasses
import com.tngtech.archunit.core.importer.ClassFileImporter
import com.tngtech.archunit.core.importer.ImportOption
import com.tngtech.archunit.lang.syntax.ArchRuleDefinition.classes
import com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses
import jakarta.persistence.Entity
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.transaction.annotation.Transactional

/** 모듈 의존 방향. Spring 컨텍스트 없이 컴파일된 클래스만 검사한다. */
class ArchitectureRulesTest {

    @Test
    fun `core와 pms 패키지를 실제로 검사한다`() {
        assertThat(production.filter { it.packageName.startsWith("studio.plm.core") }).isNotEmpty()
        assertThat(production.filter { it.packageName.startsWith("studio.plm.pms") }).isNotEmpty()
        assertThat(production.filter { it.packageName.startsWith("studio.plm.pms.api.fake") }).isEmpty()
    }

    @Test
    fun `core는 pms·pdm·앱에 의존하지 않는다`() {
        noClasses().that().resideInAPackage("studio.plm.core..")
            .should().dependOnClassesThat().resideInAnyPackage("studio.plm.pms..", "studio.plm.pdm..", "studio.plm.app..", "studio.plm")
            .check(production)
    }

    @Test
    fun `pms와 pdm은 서로 직접 의존하지 않는다`() {
        noClasses().that().resideInAPackage("studio.plm.pms..")
            .should().dependOnClassesThat().resideInAPackage("studio.plm.pdm..")
            .check(production)
        // pdm 패키지가 생기기 전까지는 대상이 없어도 통과한다.
        noClasses().that().resideInAPackage("studio.plm.pdm..")
            .should().dependOnClassesThat().resideInAPackage("studio.plm.pms..")
            .allowEmptyShould(true)
            .check(production)
    }

    @Test
    fun `pms와 pdm은 실행 모듈에 의존하지 않는다`() {
        noClasses().that().resideInAnyPackage("studio.plm.pms..", "studio.plm.pdm..")
            .should().dependOnClassesThat().resideInAnyPackage("studio.plm.app..", "studio.plm")
            .check(production)
    }

    @Test
    fun `엔티티는 data class가 아니다`() {
        classes().that().areAnnotatedWith(Entity::class.java)
            .should(
                object : com.tngtech.archunit.lang.ArchCondition<com.tngtech.archunit.core.domain.JavaClass>("not be a data class") {
                    override fun check(item: com.tngtech.archunit.core.domain.JavaClass, events: com.tngtech.archunit.lang.ConditionEvents) {
                        if (item.methods.any { it.name == "component1" }) {
                            events.add(com.tngtech.archunit.lang.SimpleConditionEvent.violated(item, "${item.name}은 data class입니다."))
                        }
                    }
                },
            ).check(production)
    }

    @Test
    fun `공통 결재 진입점은 트랜잭션을 열지 않는다`() {
        listOf("studio.plm.core.approval.ApprovalCommandFacade", "studio.plm.app.approval.ApprovalController").forEach { name ->
            val type = production.get(name)
            assertThat(type.isAnnotatedWith(Transactional::class.java)).isFalse()
            assertThat(type.methods.filter { it.isAnnotatedWith(Transactional::class.java) }).isEmpty()
        }
    }

    private companion object {
        val production: JavaClasses = ClassFileImporter()
            .withImportOption(ImportOption.DoNotIncludeTests())
            .withImportOption { location -> !location.contains("test-fixtures") && !location.contains("testFixtures") }
            .importPackages("studio.plm")
    }
}
