plugins {
    `java-library`
    `java-test-fixtures`
}

dependencies {
    api(project(":plm-core"))
    implementation(libs.spring.boot.starter.web)
    implementation(libs.jackson.module.kotlin)
    implementation(libs.kotlin.reflect)

    testFixturesApi(project(":plm-core"))
    testFixturesApi(testFixtures(project(":plm-core")))
    testFixturesApi(libs.spring.boot.starter.test)

    testImplementation(libs.spring.boot.starter.test)
    testImplementation(libs.junit.jupiter)
    testImplementation(libs.flyway.core)
    testRuntimeOnly(libs.junit.platform.launcher)
    testRuntimeOnly(libs.h2)
}

tasks.withType<Test>().configureEach {
    // BOM 스키마 계약 테스트가 docs/pdm의 기준 DDL을 읽는다.
    systemProperty("plm.repo.root", rootProject.projectDir.absolutePath)
}
