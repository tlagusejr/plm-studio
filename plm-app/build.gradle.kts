import org.springframework.boot.gradle.tasks.bundling.BootJar
import org.springframework.boot.gradle.tasks.run.BootRun
import java.util.zip.ZipInputStream

plugins {
    alias(libs.plugins.spring.boot)
}

val swaggerUi: Configuration by configurations.creating {
    description = "Swagger UI 배포본. 아래 swaggerUiResources가 풀어서 개발 클래스패스에만 넣는다."
    isCanBeConsumed = false
}

// 화면(webjar)과 docs의 계약 파일을 classpath:/swagger-ui/ 한곳에 모은다.
// webjar를 그대로 의존하면 Spring Boot가 모든 프로파일에서 /webjars/**로 공개하므로 풀어서 쓴다.
val swaggerUiResources = tasks.register<Sync>("swaggerUiResources") {
    into(layout.buildDirectory.dir("swagger-ui-resources"))
    into("swagger-ui") {
        from({ swaggerUi.map { zipTree(it) } }) {
            include("META-INF/resources/webjars/swagger-ui/*/**")
            include("META-INF/LICENSE*", "META-INF/NOTICE*")
            exclude("**/*.map", "**/swagger-initializer.js", "**/package.json", "**/README.md")
            eachFile { path = "swagger-ui/$name" }
            includeEmptyDirs = false
        }
        from("src/swagger")
        from(rootProject.file("docs/openapi.yaml")) { rename { "pms.yaml" } }
        from(rootProject.file("docs/pdm/openapi.yaml")) { rename { "pdm.yaml" } }
    }
}

dependencies {
    implementation(project(":plm-core"))
    implementation(project(":pms"))
    implementation(project(":pdm"))
    implementation(libs.spring.boot.starter.web)
    implementation(libs.spring.boot.starter.actuator)
    implementation(libs.spring.boot.starter.cache)
    implementation(libs.micrometer.registry.prometheus)
    implementation(libs.jackson.module.kotlin)
    implementation(libs.kotlin.reflect)
    implementation(libs.flyway.core)
    runtimeOnly(libs.flyway.mysql)
    runtimeOnly(libs.h2)
    runtimeOnly(libs.mysql.connector.j)

    swaggerUi(libs.swagger.ui)
    // bootRun과 테스트에서만 보인다. bootJar에는 들어가지 않는다.
    testAndDevelopmentOnly(files(swaggerUiResources))

    testImplementation(testFixtures(project(":pms")))
    testImplementation(testFixtures(project(":pdm")))
    testImplementation(libs.spring.boot.starter.test)
    testImplementation(libs.junit.jupiter)
    testImplementation(libs.archunit.junit5)
    testRuntimeOnly(libs.junit.platform.launcher)
}

tasks.named<Jar>("jar") {
    enabled = false
}

val verifyBootJarContents = tasks.register("verifyBootJarContents") {
    group = "verification"
    description = "배포 파일에 Swagger 화면, 계약 파일, webjar가 없는지 안에 든 라이브러리까지 열어 확인한다."
    val bootJar = tasks.named<BootJar>("bootJar").flatMap { it.archiveFile }
    inputs.file(bootJar)
    doLast {
        val forbidden = Regex("""(^|/)(webjars|swagger-ui[^/]*)(/|$)|(^|/)(openapi|pms|pdm)\.ya?ml$""", RegexOption.IGNORE_CASE)
        val found = mutableListOf<String>()
        var libraries = 0
        ZipInputStream(bootJar.get().asFile.inputStream().buffered()).use { outer ->
            generateSequence { outer.nextEntry }.forEach { entry ->
                if (forbidden.containsMatchIn(entry.name)) found += entry.name
                if (entry.name.endsWith(".jar")) {
                    libraries++
                    val inner = ZipInputStream(outer)
                    generateSequence { inner.nextEntry }.map { it.name }.filter(forbidden::containsMatchIn).forEach { found += "${entry.name}!/$it" }
                }
            }
        }
        if (libraries == 0) throw GradleException("배포 파일에서 라이브러리를 찾지 못해 내용을 확인할 수 없습니다.")
        if (found.isNotEmpty()) {
            throw GradleException("배포 파일에 개발용 파일이 ${found.size}개 들어 있습니다:\n" + found.take(10).joinToString("\n") { "- $it" })
        }
    }
}

// 배포 파일을 만들 때마다 확인한다. 통합 게이트도 bootJar를 만들므로 함께 실행된다.
tasks.named<BootJar>("bootJar") {
    finalizedBy(verifyBootJarContents)
}

tasks.named<BootRun>("bootRun") {
    // 로컬 파일 H2(.local/)가 항상 저장소 루트 기준으로 생기게 한다.
    workingDir = rootProject.projectDir
}

tasks.withType<Test>().configureEach {
    // 일반 테스트와 MySQL 테스트는 셸의 운영 보관 경로를 사용하지 않는다.
    environment.remove("PLM_CLIENT_ERROR_LOG_DIR")
    systemProperty("plm.observability.client-error-log-dir", "")
    // 계약 테스트가 docs/openapi.yaml을 읽는다.
    systemProperty("plm.repo.root", rootProject.projectDir.absolutePath)
    // 개발자 셸의 데모 스위치와 BOM 설정이 "기본값" 검증을 바꾸지 않게 한다.
    // MAXTREEDEPTH와 DRAFTSOURCECORRECTIONENABLED는 문서에 없지만 Spring Boot가 plm.pdm.bom 설정으로 받아들인다.
    listOf(
        "PLM_DEMO", "PLM_SEED", "PLM_PDM_BOM_MAX_TREE_DEPTH", "PLM_PDM_BOM_MAXTREEDEPTH",
        "PLM_PDM_BOM_DRAFT_SOURCE_CORRECTION_ENABLED", "PLM_PDM_BOM_DRAFTSOURCECORRECTIONENABLED",
    ).forEach { environment.remove(it) }
    // 선택 정책의 기본 꺼짐 검증도 셸 설정과 분리한다.
    listOf("PLM_PDM_REQUIRED_FILE_SCOPES", "PLM_PDM_CHECKOUT_RECOVERY_SCOPES", "PLM_PDM_ECO_CANCEL_SCOPES").forEach { environment.remove(it) }
}

tasks.named<Test>("test") {
    useJUnitPlatform { excludeTags("mysql") }
}

tasks.register<Test>("testMysql") {
    group = "verification"
    description = "@Tag(\"mysql\")만 실제 MySQL 8.0에서 실행한다. 연결 정보 부재·테스트 미발견은 실패다."
    val testSourceSet = sourceSets["test"]
    testClassesDirs = testSourceSet.output.classesDirs
    classpath = testSourceSet.runtimeClasspath
    useJUnitPlatform { includeTags("mysql") }
    // 단독 실행이나 --tests 부분 실행도 기준선(최소 수·필수 5건·스킵 0건)을 통과해야 성공한다. check에는 연결하지 않는다.
    finalizedBy(rootProject.tasks.named("verifyMysqlTestXml"))

    val executed = intArrayOf(0)
    addTestListener(object : TestListener {
        override fun beforeSuite(suite: TestDescriptor) = Unit
        override fun afterSuite(suite: TestDescriptor, result: TestResult) = Unit
        override fun beforeTest(testDescriptor: TestDescriptor) = Unit
        override fun afterTest(testDescriptor: TestDescriptor, result: TestResult) {
            if (result.resultType != TestResult.ResultType.SKIPPED) executed[0]++
        }
    })
    doFirst {
        executed[0] = 0
        val missing = listOf("DB_URL", "DB_USER", "DB_PASSWORD").filter { System.getenv(it).isNullOrBlank() }
        if (missing.isNotEmpty()) throw GradleException("testMysql에는 실제 MySQL 8.0 연결이 필요합니다. 누락된 환경변수: $missing")
        if (!System.getenv("DB_URL").startsWith("jdbc:mysql:")) throw GradleException("testMysql의 DB_URL은 jdbc:mysql: 이어야 합니다.")
    }
    doLast {
        if (executed[0] == 0) throw GradleException("testMysql에서 실행된 @Tag(\"mysql\") 테스트가 없습니다.")
    }
}
