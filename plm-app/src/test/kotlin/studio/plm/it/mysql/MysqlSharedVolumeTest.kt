package studio.plm.it.mysql

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.context.annotation.Primary
import org.springframework.test.context.TestPropertySource
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.it.pdm.vault.SharedVolumeContract
import studio.plm.pdm.vault.DocumentVolumeReferences
import studio.plm.pdm.vault.VolumeReferences
import javax.sql.DataSource

/** 공유 시험은 test 단독이다. CI의 전용 MySQL 스키마와 실제 드라이버를 명시한다. */
@Tag("mysql")
@Import(MysqlSharedVolumeTest.Isolation::class)
@PdmIntegrationTest
@TestPropertySource(properties = [
    "spring.datasource.url=\${DB_URL}",
    "spring.datasource.username=\${DB_USER}",
    "spring.datasource.password=\${DB_PASSWORD}",
    "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
])
class MysqlSharedVolumeTest : SharedVolumeContract() {
    // plm_test를 먼저 쓴 다른 계약 시험은 로컬 임시 금고를 이미 제거했거나 가상 키를 사용한다.
    // 컨텍스트 생성 전의 메타 ID만 격리한다. 이 시험에서 만든 참조는 누락돼도 제외하지 않는다.
    @TestConfiguration
    class Isolation {
        @Bean @Primary
        fun currentVolume(all: DocumentVolumeReferences): VolumeReferences {
            val prior = mutableSetOf<String>()
            all.visit { prior.add(it.id) }
            return VolumeReferences { check -> all.visit { if (it.id !in prior) check(it) } }
        }
    }

    @Test
    fun mysqlSharedVolumeUsesDedicatedSchema(@Autowired source: DataSource) {
        source.connection.use {
            assertThat(it.metaData.databaseProductName).isEqualTo("MySQL")
            assertThat(it.metaData.databaseProductVersion).startsWith("8.0.")
            assertThat(it.catalog).isEqualTo("plm_test")
        }
    }
}
