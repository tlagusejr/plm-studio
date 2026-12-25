package studio.plm.pdm.api

import java.time.Instant

/** ECO 대상 하나의 영향 계산 결과. */
enum class EcoImpactStatus {
    /** 모두 계산했다. 경로가 비면 어떤 BOM의 최신 발행본도 직접이나 하위를 거쳐 쓰지 않는다는 뜻이다. */
    CALCULATED,

    /** 전개 상한에 걸려 일부 경로만 담았다. 비어 있어도 영향이 없다는 뜻이 아니다. */
    PARTIAL,

    /** 저장된 변경 전 개정이 없다. 첫 발행일 때 그렇다. 발행된 적이 있는 대상을 비워 둔 초안도 같으며, 그 초안은 상신할 때 거절된다. */
    FIRST_RELEASE,

    /** 영향을 계산하지 않는 유형(문서)이다. */
    NOT_APPLICABLE,
}

/** 대상 하나의 영향. 계산하지 않은 값은 빈 목록이 아니라 null이다. */
data class EcoImpactItem(
    val target: EcoItemView,
    val status: EcoImpactStatus,
    /** 품목 대상만. 변경 전 개정을 쓰는 상위 조립품의 경로다. */
    val usedIn: List<WhereUsedPath>?,
    /** 품목 대상만. [usedIn]에 나오는 BOM 개정 가운데 그 BOM의 최신 발행본이 아닌 것. 상위가 아직 이전 개정을 고정하고 있다. */
    val supersededBomRevisionIds: List<String>?,
    /** BOM 대상만. 변경 전과 후의 직속 행 차이다. */
    val lineChanges: List<BomDiffEntry>?,
)

/**
 * 저장된 ECO의 대상별 영향. 조회할 때마다 계산하고, 상신할 때는 계산한 값을 근거([EcoImpactEvidence])로 저장한다.
 *
 * 여기서 쓰는 타입은 근거의 저장 형식이기도 하다. 필드를 더할 때는 기본값을 두고, 필드나 enum 값을 빼거나 이름을 바꾸지 않는다.
 */
data class EcoImpact(
    val ecoId: String,
    /** 전개 상한에 걸려 [EcoImpactStatus.PARTIAL]인 대상이 있다. */
    val partial: Boolean,
    val items: List<EcoImpactItem>,
)

/** 상신할 때 저장한 영향 근거. 저장 당시의 번호, 이름, 개정 표시, 상태를 그대로 보여 준다. */
data class EcoImpactEvidence(
    val approvalId: String,
    val ecoId: String,
    val submittedAt: Instant,
    /** 이 기능이 생기기 전에 상신한 결재면 null이다. 영향이 없다는 뜻이 아니라 근거가 없다는 뜻이다. */
    val impact: EcoImpact?,
    /** [impact]의 경로에 나오는 루트 품목 개정 ID → 이름. 근거가 없으면 null이다. */
    val rootPartNames: Map<String, String>?,
)

/**
 * 품목 개정 하나를 쓰는 경로. [partial]이면 상한에 걸리기 전에 최상위까지 닿은 경로만 담은 일부다.
 *
 * @property supersededBomRevisionIds [paths]에 나오는 BOM 개정 가운데 그 BOM의 최신 발행본이 아닌 것
 */
data class PartUsagePaths(val paths: List<WhereUsedPath>, val partial: Boolean, val supersededBomRevisionIds: List<String>)

/**
 * ECO 영향 계산에 필요한 BOM 자료. A(bom)가 구현하고 B(change)가 쓴다.
 *
 * 권한과 대상의 소속은 호출자가 확인한다. 잠그지 않고 데이터를 바꾸지 않는다.
 */
interface PdmBomImpactSource {
    /**
     * 품목 대상이 고정한 변경 전 개정을 쓰는 같은 범위의 EBOM 경로.
     *
     * 각 BOM의 최신 발행본에서 출발해 그 구조가 실제로 고정한 하위 개정까지 본다. 맨 위는 언제나 최신 발행본이다.
     *
     * 전개와 결과 크기의 상한은 [items] 전체에 한 번 적용한다. 앞에서부터 계산하므로 상한에 걸리면 뒤의 대상은 빈 일부가 될 수 있다.
     *
     * @param items fromRevisionId가 있는 품목 대상
     * @return 변경 전 개정 ID → 경로
     */
    fun usagesOfReleased(scopeId: String, items: List<ReleaseItem>): Map<String, PartUsagePaths>

    /**
     * BOM 대상의 변경 전과 후의 직속 행 차이. BOM 개정 비교 API와 같은 규칙이다.
     *
     * @param items fromRevisionId가 있는 BOM 대상
     * @return 변경 후 개정 ID → 행 차이
     */
    fun lineChanges(items: List<ReleaseItem>): Map<String, List<BomDiffEntry>>
}
