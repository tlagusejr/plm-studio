package studio.plm

import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.context.properties.ConfigurationPropertiesScan
import org.springframework.boot.runApplication

/** core, pms, pdm을 조립하는 유일한 실행 진입점. 엔티티·저장소·컴포넌트는 studio.plm 아래에서 스캔한다. */
@SpringBootApplication
@ConfigurationPropertiesScan("studio.plm.app")
class PlmStudioApplication

fun main(args: Array<String>) {
    runApplication<PlmStudioApplication>(*args)
}
