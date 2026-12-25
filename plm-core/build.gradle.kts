plugins {
    `java-library`
    `java-test-fixtures`
}

dependencies {
    api(libs.spring.boot.starter.data.jpa)
    api(libs.spring.boot.starter.validation)
    api(libs.spring.boot.starter.cache)
    implementation(libs.caffeine)
    implementation(libs.micrometer.core)
    implementation(libs.kotlin.reflect)
    implementation(libs.spring.security.crypto)

    testImplementation(libs.spring.boot.starter.test)
    testImplementation(libs.junit.jupiter)
    testRuntimeOnly(libs.junit.platform.launcher)
    testRuntimeOnly(libs.flyway.core)
    testRuntimeOnly(libs.h2)

    // 순수 JDK JDBC 프록시(SqlCountCapture)와 이를 끼우는 테스트 구성. 외부 관측 라이브러리는 쓰지 않는다.
    testFixturesApi(libs.spring.boot.starter.test)
}
