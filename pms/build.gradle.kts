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
    testRuntimeOnly(libs.junit.platform.launcher)
    testRuntimeOnly(libs.flyway.core)
    testRuntimeOnly(libs.h2)
}
