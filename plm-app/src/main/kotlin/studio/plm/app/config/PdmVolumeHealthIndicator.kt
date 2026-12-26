package studio.plm.app.config

import org.springframework.boot.actuate.availability.ReadinessStateHealthIndicator
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.boot.availability.ApplicationAvailability
import org.springframework.boot.availability.AvailabilityState
import org.springframework.boot.availability.ReadinessState
import org.springframework.stereotype.Component
import studio.plm.pdm.api.PdmVolumeHealth

/** 공유 볼륨을 선택한 슬롯만 기본 준비 조건에 볼륨 검사를 추가한다. 생존 상태는 바꾸지 않는다. */
@Component("readinessStateHealthIndicator")
@ConditionalOnProperty(name = ["plm.pdm.volume.provider"], havingValue = "shared")
class PdmVolumeHealthIndicator(availability: ApplicationAvailability, private val volume: PdmVolumeHealth) :
    ReadinessStateHealthIndicator(availability) {
    override fun getState(applicationAvailability: ApplicationAvailability): AvailabilityState {
        val state = super.getState(applicationAvailability)
        return if (state == ReadinessState.ACCEPTING_TRAFFIC && !volume.ready()) ReadinessState.REFUSING_TRAFFIC else state
    }
}
