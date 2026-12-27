package studio.plm.pdm.api

/** 준비 확인 전용. 저장 위치와 키, 실패 원인을 경계 밖으로 보내지 않는다. */
fun interface PdmVolumeHealth {
    fun ready(): Boolean
}
