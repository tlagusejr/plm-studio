package studio.plm.core.common

/** 모듈 코드. 참조·결재 대상·리비전 체계·해석기는 모두 이 값으로 구분한다. */
object ModuleCodes {
    const val PMS = "PMS"
    const val PDM = "PDM"

    /** 어느 업무 모듈에도 속하지 않는 공통 객체. 사용자와 결재 요청이다. */
    const val CORE = "CORE"
}

/**
 * 모듈 경계를 넘는 객체 참조. ID는 불투명 문자열이며 모듈 사이에 FK·조인을 두지 않는다.
 *
 * `revisionId`가 null이면 객체 자체(또는 최신본)를, 값이 있으면 특정 리비전을 가리킨다.
 */
data class ExternalArtifactRef(
    val module: String,
    val entityType: String,
    val entityId: String,
    val revisionId: String? = null,
) {
    init {
        require(module.isNotBlank() && entityType.isNotBlank() && entityId.isNotBlank()) {
            "module, entityType, entityId는 비울 수 없습니다."
        }
        require(revisionId == null || revisionId.isNotBlank()) { "revisionId는 null이거나 비어 있지 않아야 합니다." }
    }

    /** 리비전을 뺀 객체 참조. 같은 객체인지 비교할 때 사용한다. */
    fun withoutRevision(): ExternalArtifactRef = if (revisionId == null) this else copy(revisionId = null)

    fun withRevision(revisionId: String): ExternalArtifactRef = copy(revisionId = revisionId)
}

/** 권한·잠금·감사의 소속 범위. PMS에서는 `PMS` + projectId다. */
data class ScopeRef(val module: String, val id: String) {
    init {
        require(module.isNotBlank() && id.isNotBlank()) { "scope의 module과 id는 비울 수 없습니다." }
    }
}
