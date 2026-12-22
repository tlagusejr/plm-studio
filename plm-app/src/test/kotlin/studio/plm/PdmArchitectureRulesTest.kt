package studio.plm

import com.tngtech.archunit.core.domain.JavaClasses
import com.tngtech.archunit.core.importer.ClassFileImporter
import com.tngtech.archunit.core.importer.ImportOption
import com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

/** PDM 내부 경계. A(part, bom)와 B(vault, change)는 api 포트로만 만난다. 기능 패키지가 없어도 통과한다. */
class PdmArchitectureRulesTest {
    @Test
    fun `pdm 공통 패키지를 실제로 검사하고 허용한 패키지만 둔다`() {
        val packages = production.filter { it.packageName.startsWith("studio.plm.pdm") }.map { it.packageName.removePrefix("studio.plm.pdm.").substringBefore('.') }.toSet()
        assertThat(packages).contains("api", "shared").isSubsetOf("api", "shared", "part", "bom", "vault", "change")
    }

    @Test
    fun `api는 구현을 모르고 shared는 기능을 모른다`() {
        noClasses().that().resideInAPackage("studio.plm.pdm.api..")
            .should().dependOnClassesThat().resideInAnyPackage("studio.plm.pdm.shared..", *A, *B).check(production)
        noClasses().that().resideInAPackage("studio.plm.pdm.shared..")
            .should().dependOnClassesThat().resideInAnyPackage(*A, *B).check(production)
    }

    @Test
    fun `A와 B 기능은 서로 직접 의존하지 않는다`() {
        noClasses().that().resideInAnyPackage(*A).should().dependOnClassesThat().resideInAnyPackage(*B).allowEmptyShould(true).check(production)
        noClasses().that().resideInAnyPackage(*B).should().dependOnClassesThat().resideInAnyPackage(*A).allowEmptyShould(true).check(production)
    }

    @Test
    fun `core는 PDM 전용 분기를 갖지 않고 앱은 pdm api만 쓴다`() {
        noClasses().that().resideInAPackage("studio.plm.core..").should().dependOnClassesThat().resideInAPackage("studio.plm.pdm..").check(production)
        noClasses().that().resideInAPackage("studio.plm.app..")
            .should().dependOnClassesThat().resideInAnyPackage("studio.plm.pdm.shared..", *A, *B).check(production)
    }

    @Test
    fun `운영 클래스에 대역이 없다`() {
        assertThat(production.filter { c -> c.packageName.split('.').any { it == "fake" || it == "testkit" } || c.simpleName.startsWith("Fake") }).isEmpty()
    }

    private companion object {
        val A = arrayOf("studio.plm.pdm.part..", "studio.plm.pdm.bom..")
        val B = arrayOf("studio.plm.pdm.vault..", "studio.plm.pdm.change..")
        val production: JavaClasses = ClassFileImporter()
            .withImportOption(ImportOption.DoNotIncludeTests())
            .withImportOption { location -> !location.contains("test-fixtures") && !location.contains("testFixtures") }
            .importPackages("studio.plm")
    }
}
