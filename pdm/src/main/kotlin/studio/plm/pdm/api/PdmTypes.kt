package studio.plm.pdm.api

import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import java.math.BigDecimal
import java.util.Locale

/** PDM 접근 범위의 멤버 역할. PMS의 ProjectRole과 연결하지 않는다. */
enum class PdmRole {
    /** 멤버를 관리한다. 편집 권한은 EDITOR와 같고 남의 초안을 고칠 수는 없다. */
    MANAGER,
    EDITOR,
    APPROVER,
    VIEWER,
    ;

    /** 생성·자기 초안 편집·체크아웃을 할 수 있는 역할. */
    val canEdit: Boolean get() = this == MANAGER || this == EDITOR
}

/**
 * 범위에서 품목·BOM·문서·ECO·ECR의 소유자를 바꿀 수 있는 사람. MANAGER는 어느 규칙에서도 바꿀 수 있다.
 *
 * 엄격한 값을 앞에 둔다. 요청에 순번 0이 들어와도 권한이 넓어지지 않는다.
 */
enum class PdmOwnerChangeRule {
    /** MANAGER만. */
    MANAGER_ONLY,

    /** MANAGER와 편집 역할인 현재 소유자. 기본값이다. */
    MANAGER_AND_OWNER,
}

/** 설계 BOM과 제조 BOM. MBOM은 발행된 EBOM 개정을 원본으로 고정해 전용 요청으로만 만든다. */
enum class BomUsage { EBOM, MBOM }

/** 목록과 역조회에서 고르는 용도. 생략하면 EBOM이다. */
enum class BomUsageFilter {
    EBOM,
    MBOM,
    ALL,
    ;

    fun accepts(usage: BomUsage) = this == ALL || name == usage.name
}

/**
 * 반려·회수되면 DRAFT로 돌아가 다시 편집·상신할 수 있다. 이력은 결재와 감사 기록에 남는다.
 *
 * CANCELLED는 쓰지 않은 초안을 닫은 끝 상태다. 선택 마이그레이션과 범위 정책을 켠 곳에서만 생긴다.
 */
enum class EcoStatus { DRAFT, IN_REVIEW, RELEASED, CANCELLED }

/** ECR은 변경 요청이며 릴리스하지 않는다. 반려·회수되면 DRAFT로 돌아가고 draftRevision이 1 오른다. */
enum class EcrStatus { DRAFT, IN_REVIEW, APPROVED }

enum class BomDiffKind { ADDED, REMOVED, QUANTITY_CHANGED, REVISION_CHANGED, ATTRIBUTE_CHANGED }

/** PDM 객체 참조와 결재 대상 유형. 구현은 문자열을 직접 쓰지 않는다. */
object PdmRefs {
    const val SCOPE = "SCOPE"
    const val MEMBER = "MEMBER"
    const val PART = "PART"

    /** entityId는 BOM 뷰(루트 품목 + 용도)의 ID다. */
    const val BOM = "BOM"
    const val DOCUMENT = "DOCUMENT"
    const val ECO = "ECO"
    const val ECN = "ECN"
    const val ECR = "ECR"

    /** ECO가 릴리스할 수 있는 유형. 잠금 순서도 이 문자열의 오름차순이다. */
    val RELEASABLE: Set<String> = sortedSetOf(BOM, DOCUMENT, PART)

    fun scope(scopeId: String) = ScopeRef(ModuleCodes.PDM, scopeId)

    fun ref(type: String, id: String, revisionId: String? = null) = ExternalArtifactRef(ModuleCodes.PDM, type, id, revisionId)
}

/** 품번·문서번호·ECO 번호·범위 코드의 단일 정규화. 저장·조회·중복 검사에서 같은 값을 쓴다. */
object PdmNumbers {
    private val PATTERN = Regex("^[A-Z0-9][A-Z0-9._-]{0,63}$")

    /** 형식을 검사하지 않고 비교용 표기만 맞춘다. 앞뒤 공백을 떼고 로캘과 무관하게 대문자로 바꾸며 앞자리 0은 그대로 둔다. */
    fun canonical(raw: String): String = raw.trim().uppercase(Locale.ROOT)

    fun normalize(raw: String, field: String): String {
        val value = canonical(raw)
        if (!PATTERN.matches(value)) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, "영문 대문자·숫자·._- 1~64자이며 영문이나 숫자로 시작해야 합니다.")
        }
        return value
    }
}

/**
 * BOM 수량. DB는 DECIMAL(18,6), JSON은 정밀도를 잃지 않도록 10진 문자열이다.
 *
 * 지수 표기와 반올림을 허용하지 않는다. 0 이하·정수부 12자리 초과·소수부 6자리 초과는 400이다.
 */
object PdmQuantity {
    private val PATTERN = Regex("^[0-9]{1,12}(\\.[0-9]{1,6})?$")

    fun parse(raw: String, field: String): BigDecimal {
        if (!PATTERN.matches(raw)) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, field, "수량은 정수부 12자리, 소수부 6자리 이하의 10진수입니다.")
        }
        val value = BigDecimal(raw)
        if (value.signum() <= 0) throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, field, "수량은 0보다 커야 합니다.")
        return value
    }

    /** 1.500000 → "1.5", 100 → "100". 비교와 응답에 같은 표현을 쓴다. */
    fun format(value: BigDecimal): String = value.stripTrailingZeros().toPlainString()
}
