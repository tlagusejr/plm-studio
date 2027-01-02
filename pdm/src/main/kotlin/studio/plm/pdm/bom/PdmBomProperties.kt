package studio.plm.pdm.bom

import org.springframework.boot.context.properties.ConfigurationProperties

/**
 * BOM 설정. 값은 기동 때 한 번 읽으며 바꾸려면 재시작해야 한다.
 *
 * @property maxTreeDepth 트리 조회가 전개하는 레벨의 상한. 상한은 노드 상한 [MAX_BOM_NODES]와 같다.
 *   빈 값이 조용히 기본값이 되지 않게 문자열로 받아 직접 검사한다.
 * @property draftSourceCorrectionEnabled 작성 중인 MBOM의 원본을 새 반복으로 정정하는 선택 기능. 업무 결정 전이므로 기본은 꺼짐이다.
 */
@ConfigurationProperties("plm.pdm.bom")
data class PdmBomProperties(val maxTreeDepth: String = "100", val draftSourceCorrectionEnabled: Boolean = false) {
    val treeDepthLimit: Int = requireNotNull(maxTreeDepth.trim().toIntOrNull()?.takeIf { it in 1..MAX_BOM_NODES }) {
        "plm.pdm.bom.max-tree-depth는 1 이상 $MAX_BOM_NODES 이하의 정수여야 합니다. 입력값: '$maxTreeDepth'"
    }
}
