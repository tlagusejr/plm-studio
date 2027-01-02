import groovy.json.JsonSlurper
import io.spring.gradle.dependencymanagement.dsl.DependencyManagementExtension
import org.jetbrains.kotlin.allopen.gradle.AllOpenExtension
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinJvmProjectExtension
import org.springframework.boot.gradle.plugin.SpringBootPlugin
import java.util.UUID
import javax.xml.parsers.DocumentBuilderFactory

plugins {
    alias(libs.plugins.kotlin.jvm) apply false
    alias(libs.plugins.kotlin.spring) apply false
    alias(libs.plugins.kotlin.jpa) apply false
    alias(libs.plugins.kotlin.allopen) apply false
    alias(libs.plugins.spring.boot) apply false
    alias(libs.plugins.spring.dependency.management) apply false
}

val catalog = libs

/** 이번 Gradle 실행을 구분하는 값. XML 게이트가 이전 실행 결과의 재사용을 거부하는 기준이다. */
val testInvocationId: String = UUID.randomUUID().toString()

allprojects {
    group = "studio.plm"
    version = "0.1.0-SNAPSHOT"
}

subprojects {
    apply(plugin = "org.jetbrains.kotlin.jvm")
    apply(plugin = "org.jetbrains.kotlin.plugin.spring")
    apply(plugin = "org.jetbrains.kotlin.plugin.jpa")
    apply(plugin = "org.jetbrains.kotlin.plugin.allopen")
    apply(plugin = "io.spring.dependency-management")

    extensions.configure<KotlinJvmProjectExtension> {
        jvmToolchain(catalog.versions.java.get().toInt())
        compilerOptions {
            jvmTarget.set(JvmTarget.JVM_21)
            // Spring Data @Query의 :이름 파라미터와 생성자 바인딩에 필요하다.
            javaParameters.set(true)
            freeCompilerArgs.add("-Xjsr305=strict")
        }
    }

    extensions.configure<AllOpenExtension> {
        annotation("jakarta.persistence.Entity")
        annotation("jakarta.persistence.MappedSuperclass")
        annotation("jakarta.persistence.Embeddable")
    }

    extensions.configure<DependencyManagementExtension> {
        imports {
            mavenBom(SpringBootPlugin.BOM_COORDINATES) {
                bomProperty("kotlin.version", catalog.versions.kotlin.get())
                bomProperty("flyway.version", catalog.versions.flyway.get())
                bomProperty("jackson-bom.version", catalog.versions.jackson.get())
                bomProperty("h2.version", catalog.versions.h2.get())
                bomProperty("mysql.version", catalog.versions.mysql.get())
                bomProperty("junit-jupiter.version", catalog.versions.junit.jupiter.get())
            }
        }
    }

    tasks.withType<JavaCompile>().configureEach {
        options.encoding = "UTF-8"
    }

    tasks.withType<Test>().configureEach {
        useJUnitPlatform()
        // 모듈 안의 테스트는 한 JVM에서 순서대로 실행한다(H2 메모리 DB·장벽 테스트 격리).
        maxParallelForks = 1
        // 통합 테스트가 Spring 컨텍스트 여러 개를 함께 캐시하고, 20MiB 스트리밍·대용량 BOM 영향 테스트도 같은 JVM에서 돈다.
        // v1.3.0의 plm-app 전체 테스트는 1GB에서도 메모리가 모자라 도중에 멈췄으므로 2g를 쓴다.
        maxHeapSize = "2g"
        jvmArgs("-Dfile.encoding=UTF-8", "-Duser.language=ko", "-XX:+EnableDynamicAgentLoading", "-XX:TieredStopAtLevel=1")
        // C1만 쓰면 코드 캐시 기본값이 48MB다. 다 차면 VirtualMachineError가 나고 클래스의 남은 테스트가 건너뛴 것으로 끝난다.
        jvmArgs("-XX:ReservedCodeCacheSize=128m")
        testLogging {
            events("failed", "skipped")
            exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
        }
        // XML 게이트는 이번 실행의 결과만 인정하므로 항상 새로 실행하고 이전 XML을 지운다.
        outputs.upToDateWhen { false }
        val xmlDir = reports.junitXml.outputLocation
        val marker = layout.buildDirectory.file("test-gate/$name.invocation")
        val invocation = testInvocationId
        doFirst {
            xmlDir.get().asFile.listFiles { f -> f.name.startsWith("TEST-") && f.name.endsWith(".xml") }
                ?.forEach { it.delete() }
            marker.get().asFile.apply { parentFile.mkdirs() }.writeText(invocation)
        }
    }
}

/**
 * docs/test-baseline.json 기준 JUnit XML 게이트.
 *
 * `-PtestBaselineStage=wave1`이면 W1 단독 커밋 기준, 생략하면 통합 커밋(integration) 기준을 적용한다.
 */
fun registerXmlGate(gateName: String, baselineKey: String, testTaskPath: String) =
    tasks.register(gateName) {
        group = "verification"
        description = "$testTaskPath 의 JUnit XML을 docs/test-baseline.json 기준선과 대조한다."
        dependsOn(testTaskPath)
        val baselineFile = layout.projectDirectory.file("docs/test-baseline.json").asFile
        val stage = providers.gradleProperty("testBaselineStage").orElse("integration")
        val (moduleName, taskName) = testTaskPath.removePrefix(":").split(":")
        val moduleBuild = project(":$moduleName").layout.buildDirectory
        val invocation = testInvocationId
        doLast {
            verifyJUnitXml(
                baselineFile = baselineFile,
                stage = stage.get(),
                key = baselineKey,
                xmlDir = moduleBuild.dir("test-results/$taskName").get().asFile,
                marker = moduleBuild.file("test-gate/$taskName.invocation").get().asFile,
                invocation = invocation,
            )
        }
    }

@Suppress("UNCHECKED_CAST")
fun verifyJUnitXml(baselineFile: File, stage: String, key: String, xmlDir: File, marker: File, invocation: String) {
    val root = JsonSlurper().parse(baselineFile, "UTF-8") as Map<String, Any?>
    val stages = root["stages"] as Map<String, Map<String, Any?>>
    val tasksOfStage = stages[stage]?.get("tasks") as? Map<String, Map<String, Any?>>
        ?: throw GradleException("[$key] 알 수 없는 testBaselineStage: $stage (가능: ${stages.keys})")
    val baseline = tasksOfStage[key] ?: throw GradleException("[$key] $stage 단계의 기준선이 없습니다.")
    val minExecuted = (baseline["minExecuted"] as Number).toInt()
    val allowedSkips = (baseline["allowedSkips"] as List<String>).toSet()
    val requiredTests = baseline["requiredTests"] as List<String>
    val minByPrefix = (baseline["minExecutedByPrefix"] as? Map<String, Number>).orEmpty()

    val problems = mutableListOf<String>()
    if (!marker.isFile || marker.readText() != invocation) problems += "이번 Gradle 실행에서 수행한 결과가 아닙니다(이전 실행 재사용)."
    val files = xmlDir.listFiles { f -> f.name.startsWith("TEST-") && f.name.endsWith(".xml") }?.sorted().orEmpty()
    if (files.isEmpty()) problems += "JUnit XML이 없습니다: $xmlDir"

    val passed = mutableListOf<String>()
    val seen = mutableSetOf<String>()
    var tests = 0
    var skipped = 0
    var failed = 0
    val builder = DocumentBuilderFactory.newInstance().newDocumentBuilder()
    files.forEach { file ->
        val cases = builder.parse(file).getElementsByTagName("testcase")
        for (i in 0 until cases.length) {
            val case = cases.item(i) as org.w3c.dom.Element
            val id = case.getAttribute("classname") + "." + case.getAttribute("name").removeSuffix("()")
            tests++
            // 매개변수 테스트의 표시 이름("[1] ...")은 메서드가 달라도 같을 수 있어 중복 판정에서 뺀다.
            if (!seen.add(id) && !case.getAttribute("name").startsWith("[")) problems += "중복 집계된 테스트: $id"
            when {
                case.getElementsByTagName("failure").length > 0 || case.getElementsByTagName("error").length > 0 -> {
                    failed++
                    problems += "실패: $id"
                }
                case.getElementsByTagName("skipped").length > 0 -> {
                    skipped++
                    if (id !in allowedSkips) problems += "허용되지 않은 스킵: $id"
                }
                else -> passed += id
            }
        }
    }
    val executed = tests - skipped
    if (executed < minExecuted) problems += "실행 수 $executed < 기준선 $minExecuted"
    minByPrefix.forEach { (prefix, min) ->
        val count = passed.count { it.startsWith(prefix) }
        if (count < min.toInt()) problems += "$prefix* 성공 수 $count < 기준선 $min"
    }
    // 필수 이름은 "클래스.메서드" 전체 또는 메서드명만 적을 수 있으며 정확히 한 건이 성공해야 한다.
    requiredTests.forEach { required ->
        val count = passed.count { it == required || it.substringAfterLast('.') == required }
        if (count != 1) problems += "필수 테스트 '$required' 성공 건수 $count (1이어야 함)"
    }
    println("[$key/$stage] tests=$tests executed=$executed skipped=$skipped failed=$failed baseline=$minExecuted")
    if (problems.isNotEmpty()) {
        throw GradleException("[$key/$stage] JUnit XML 게이트 실패:\n - " + problems.joinToString("\n - "))
    }
}

val gateCore = registerXmlGate("verifyCoreTestXml", ":plm-core:test", ":plm-core:test")
val gatePms = registerXmlGate("verifyPmsTestXml", ":pms:test", ":pms:test")
val gatePdm = registerXmlGate("verifyPdmTestXml", ":pdm:test", ":pdm:test")
val gateApp = registerXmlGate("verifyAppTestXml", ":plm-app:test", ":plm-app:test")

registerXmlGate("verifyMysqlTestXml", ":plm-app:testMysql", ":plm-app:testMysql")

val verifyTestBaseline = tasks.register("verifyTestBaseline") {
    group = "verification"
    description = "기본(H2) 테스트 전체의 JUnit XML 게이트. MySQL은 verifyMysqlTestXml로 별도 실행한다."
    dependsOn(gateCore, gatePms, gatePdm, gateApp)
}

// `gradlew check`가 전체 기준선까지 강제한다. H2 테스트의 `--tests` 필터 실행은 이 게이트를 거치지 않는다.
// testMysql은 필터 여부와 관계없이 verifyMysqlTestXml로 마무리된다(plm-app/build.gradle.kts).
tasks.register("check") {
    group = "verification"
    description = "모든 모듈의 check와 JUnit XML 기준선을 검증한다."
    dependsOn(verifyTestBaseline)
}

tasks.register<Delete>("clean") {
    group = "build"
    delete(layout.buildDirectory)
}
