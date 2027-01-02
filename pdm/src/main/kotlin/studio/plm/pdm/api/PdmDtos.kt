package studio.plm.pdm.api

import com.fasterxml.jackson.annotation.JsonInclude
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.core.revision.RevisionView
import java.time.Instant

// docs/pdm/openapi.yaml과 1:1로 대응한다(PdmOpenApiContractTest가 필드와 필수 여부를 대조). Wave 1만 바꾼다.

/** 범위 내부 목록. */
data class PdmItemsResponse<T>(val scopeVersion: Long, val items: List<T>)

/** 범위 내부 단건. scopeVersion이 다음 쓰기의 If-Match 값이다. */
data class PdmItemResponse<T>(val scopeVersion: Long, val item: T)

/** 기존 범위에 대한 모든 쓰기의 성공 응답. */
data class PdmWriteResponse<T>(val scopeId: String, val scopeVersion: Long, val result: T)

/** 범위에 속하지 않는 목록(범위 목록). */
data class PdmScopeList(val items: List<PdmScopeView>)

data class PdmScopeView(
    val id: String,
    val code: String,
    val name: String,
    val ownerId: String,
    val myRole: PdmRole?,
    val scopeVersion: Long,
    val ownerChangeRule: PdmOwnerChangeRule,
    val policies: PdmScopePolicies = PdmScopePolicies(),
)

/** 이 범위에서 켜진 선택 정책. 서버 설정으로만 바뀌며 기본은 모두 꺼짐이다. */
data class PdmScopePolicies(
    val documentFileRequired: Boolean = false,
    val checkoutRecovery: Boolean = false,
    val ecoCancellation: Boolean = false,
)

data class PdmScopeCreate(val code: String, val name: String)

data class PdmMemberView(val userId: String, val displayName: String, val role: PdmRole)

data class PdmMemberPut(val role: PdmRole)

data class PdmDeletedResult(val id: String)

data class PdmOwnerChangeRulePut(val rule: PdmOwnerChangeRule)

data class PdmOwnerPut(val ownerId: String)

data class PdmOwnerView(val entityType: String, val entityId: String, val ownerId: String)

/** 모든 PDM 개정의 공통 표현. */
data class PdmRevisionView(
    val revisionId: String,
    val revisionLabel: String,
    val iteration: Int,
    val sequenceNo: Int,
    val state: LifecycleState,
    val createdBy: String,
    val createdAt: Instant,
    val note: String?,
) {
    companion object {
        fun of(revision: RevisionView) = PdmRevisionView(
            revisionId = revision.id,
            revisionLabel = revision.revisionLabel,
            iteration = revision.iteration,
            sequenceNo = revision.sequenceNo,
            state = revision.lifecycleState,
            createdBy = revision.createdBy,
            createdAt = revision.createdAt,
            note = revision.note,
        )
    }
}

data class PdmRevisionCreate(val change: RevisionChange, val note: String? = null)

// ---- 품목 (A) ----

data class PartView(
    val id: String,
    val number: String,
    val ownerId: String,
    val name: String,
    val description: String?,
    val unit: String,
    val revision: PdmRevisionView,
    val latestRevisionId: String,
)

data class PartCreate(val number: String, val name: String, val description: String? = null, val unit: String)

/** 최신 IN_WORK 개정의 편집 필드 전체를 교체한다. */
data class PartPut(val name: String, val description: String? = null, val unit: String)

/** Vault 문서의 고정 개정을 품목 개정에 붙인다. PDF와 STEP 파일만 받는다. 파일을 새로 올리지 않는다. */
data class PartAttachmentLink(val documentId: String, val documentRevisionId: String)

/** 품목 개정의 PDF·STEP 첨부. 형식은 [file] 이름의 확장자로 구분한다. 문서가 더 개정돼도 연결할 때의 개정·파일·해시를 그대로 가리킨다. */
data class PartAttachmentView(
    val id: String,
    val partRevisionId: String,
    val documentId: String,
    val documentNumber: String,
    val documentTitle: String,
    /** 고정한 문서 개정. state가 RELEASED이면 발행본이다. */
    val documentRevision: PdmRevisionView,
    val file: DocumentFileView,
    val linkedBy: String,
    val linkedAt: Instant,
)

// ---- BOM (A) ----

data class BomSummary(
    val id: String,
    val usage: BomUsage,
    val ownerId: String,
    val rootPartId: String,
    val rootPartNumber: String,
    val rootPartName: String,
    val rootPartRevisionId: String,
    val revision: PdmRevisionView,
    /** MBOM만 값이 있다. */
    val source: MbomSourceView?,
)

data class BomLineView(
    /** 개정을 넘어 유지되는 불변 계보 키. */
    val lineKey: String,
    val sortNo: Int,
    val childPartId: String,
    val childPartNumber: String,
    val childPartName: String,
    val childPartRevisionId: String,
    val childPartRevisionLabel: String,
    val childPartIteration: Int,
    val childBomId: String?,
    val childBomRevisionId: String?,
    /** 하위로 고정한 BOM의 용도. 고정하지 않았으면 null이다. */
    val childBomUsage: BomUsage?,
    /** [PdmQuantity]의 10진 문자열. */
    val quantity: String,
    val unit: String,
    val note: String?,
    /** 하위로 고정한 BOM 개정의 이름과 반복 번호. 고정하지 않은 행과 이 필드가 없던 때 저장한 ECO 영향 근거에서는 필드를 뺀다. */
    @field:JsonInclude(JsonInclude.Include.NON_NULL)
    val childBomRevisionLabel: String? = null,
    @field:JsonInclude(JsonInclude.Include.NON_NULL)
    val childBomIteration: Int? = null,
)

data class BomDetail(
    val id: String,
    val usage: BomUsage,
    val ownerId: String,
    val rootPartId: String,
    val rootPartNumber: String,
    val rootPartName: String,
    val rootPartRevisionId: String,
    val revision: PdmRevisionView,
    val latestRevisionId: String,
    val lines: List<BomLineView>,
    /** 여기부터는 MBOM만 값이 있고 EBOM은 null이다. */
    val source: MbomSourceView?,
    /** 행 하나가 여러 원본 행과, 원본 행 하나가 여러 행과 이어질 수 있다. */
    val lineMappings: List<MbomLineMapping>?,
    /** 이 MBOM의 어느 행과도 연결되지 않은 원본 행. */
    val unmappedSourceLineKeys: List<String>?,
    /** 원본 없음. 원본에 없는 제조 전용 품목과 아직 연결하지 않은 행을 구분하지 않는다. */
    val unmappedLineKeys: List<String>?,
    val quantityComparisons: List<MbomQuantityComparison>?,
)

/** MBOM 개정이 고정한 원본. 원본이 새로 개정돼도 바뀌지 않는다. */
data class MbomSourceView(val ebomBomId: String, val ebomRevisionId: String, val revisionLabel: String, val iteration: Int)

data class MbomLineMapping(val lineKey: String, val sourceLineKey: String)

enum class MbomQuantityState { EQUAL, DIFFERENT, NOT_COMPARABLE }

/** 대응으로 이어진 행 묶음 하나의 수량 비교. 알림일 뿐 저장과 발행을 막지 않는다. */
data class MbomQuantityComparison(
    val sourceLineKeys: List<String>,
    val lineKeys: List<String>,
    val state: MbomQuantityState,
    /** 10진 문자열. 품목 개정이나 단위가 섞여 비교할 수 없으면 null이다. */
    val sourceTotal: String?,
    val mbomTotal: String?,
)

/** 원본으로 고정할 발행된 EBOM 개정. 루트 품목과 용도는 서버가 정한다. */
data class MbomCreate(val sourceBomId: String, val sourceRevisionId: String)

/** MBOM 라인. 기존 라인은 [lineKey]를, 새 라인은 [clientLineId]를 보낸다. 둘 중 하나만 있어야 한다. */
data class MbomLineInput(
    val lineKey: String? = null,
    /** 요청 안에서만 쓰는 새 라인의 임시 ID. 서버가 발급한 키와 짝지어 돌려준다. */
    val clientLineId: String? = null,
    val sortNo: Int,
    val childPartId: String,
    val childPartRevisionId: String,
    val childBomRevisionId: String? = null,
    val quantity: String,
    val unit: String,
    val note: String? = null,
)

/** 요청에 담긴 라인 하나와 원본 라인 하나의 대응. 기존 라인은 [targetLineKey]로, 새 라인은 [clientLineId]로 가리킨다. */
data class MbomMappingInput(val targetLineKey: String? = null, val clientLineId: String? = null, val sourceLineKey: String)

/** 최신 IN_WORK MBOM 개정의 루트 개정과 라인과 대응 전체를 한 번에 교체한다. 원본 개정은 바꿀 수 없다. */
data class MbomPut(val rootPartRevisionId: String, val lines: List<MbomLineInput>, val mappings: List<MbomMappingInput>)

data class MbomCreatedLine(val clientLineId: String, val lineKey: String)

/** 저장한 MBOM과, 새 라인마다 요청의 임시 ID와 서버가 발급한 라인 키. */
data class MbomSaveResult(val bom: BomDetail, val createdLines: List<MbomCreatedLine>)

data class BomCreate(val rootPartId: String, val rootPartRevisionId: String, val usage: BomUsage = BomUsage.EBOM)

data class BomLineInput(
    /** 기존 라인은 받은 값을 그대로 보낸다. null이면 서버가 새 키를 발급한다. */
    val lineKey: String? = null,
    val sortNo: Int,
    val childPartId: String,
    val childPartRevisionId: String,
    val childBomRevisionId: String? = null,
    val quantity: String,
    val unit: String,
    val note: String? = null,
)

/** 최신 IN_WORK 개정의 루트 개정과 라인 전체를 한 번에 교체한다. */
data class BomPut(val rootPartRevisionId: String, val lines: List<BomLineInput>)

data class BomRevisionCreate(val change: RevisionChange, val rootPartRevisionId: String, val note: String? = null)

data class BomTreeNode(
    /** 루트에서 이 노드까지의 lineKey. 공유 하위 조립품이 여러 번 나와도 경로는 유일하다. */
    val path: List<String>,
    val depth: Int,
    val line: BomLineView,
    /** 경로상 수량의 곱. */
    val totalQuantity: String,
)

/** 깊이 우선 전위 순서의 평탄한 목록. */
data class BomTree(
    val bomId: String,
    val bomRevisionId: String,
    val rootPartId: String,
    val rootPartRevisionId: String,
    val nodes: List<BomTreeNode>,
)

data class WhereUsedStep(
    val bomId: String,
    val bomRevisionId: String,
    val usage: BomUsage,
    val revisionLabel: String,
    val iteration: Int,
    val state: LifecycleState,
    val rootPartId: String,
    val rootPartNumber: String,
    val rootPartRevisionId: String,
    val lineKey: String,
    val quantity: String,
)

/** 직접 상위에서 최상위까지의 경로 하나. */
data class WhereUsedPath(val steps: List<WhereUsedStep>)

data class BomDiffEntry(
    val lineKey: String,
    val kinds: List<BomDiffKind>,
    val before: BomLineView?,
    val after: BomLineView?,
)

data class BomDiff(val bomId: String, val fromRevisionId: String, val toRevisionId: String, val entries: List<BomDiffEntry>)

/** 원본 비교의 결과. 비교할 새 발행본이 없는 것과 발행본은 있는데 행 차이가 없는 것을 구분한다. */
enum class MbomSourceDiffStatus { NO_NEW_REVISION, NO_CHANGE, CHANGES }

/** 원본 EBOM의 바뀐 행 하나와, 그 행에 대응된 MBOM 행. */
data class MbomSourceDiffEntry(
    /** 원본 EBOM의 라인 키. EBOM 개정을 넘어 유지된다. */
    val sourceLineKey: String,
    val kinds: List<BomDiffKind>,
    val before: BomLineView?,
    val after: BomLineView?,
    /** 영향받는 MBOM 행(MBOM의 행 순). 대응이 없으면 빈 목록이고, 새 원본 행은 언제나 비어 있다. */
    val lineKeys: List<String>,
)

/** MBOM 개정이 고정한 원본 [source]와 같은 EBOM의 발행 개정 [target]의 직접 행 비교. */
data class MbomSourceDiff(
    val bomId: String,
    val mbomRevisionId: String,
    val source: MbomSourceView,
    val target: MbomSourceView,
    val status: MbomSourceDiffStatus,
    val entries: List<MbomSourceDiffEntry>,
    val sourceRootPartRevisionId: String,
    val targetRootPartRevisionId: String,
    /** 서버가 작성 중 MBOM의 원본 정정을 켰는지. 이 사용자가 쓸 수 있다는 뜻은 아니다. */
    val draftCorrectionEnabled: Boolean,
)

data class MbomSourceRevisionCreate(
    val mbomRevisionId: String,
    val sourceEbomRevisionId: String,
    val targetEbomRevisionId: String,
    val acknowledgeLostLinks: Boolean = false,
)

/** 작성 중인 최신 MBOM의 새 반복에 더 나중에 발행된 원본을 고정한다. 기본으로 꺼진 기능이며 두 확인을 대신 채우지 않는다. */
data class MbomDraftSourceCorrection(
    val mbomRevisionId: String,
    val sourceEbomRevisionId: String,
    val targetEbomRevisionId: String,
    val acknowledgeLostLinks: Boolean = false,
    val acknowledgeCorrection: Boolean = false,
)

/** CAD에서 내보낸 한 단계 부품 목록의 행. 저장하지 않는다. */
data class CadComparisonRowInput(
    /** 원본 파일의 행 번호. 요청 안에서 유일한 양수다. */
    val rowNumber: Int,
    val partNumber: String,
    /** 지수와 부호가 없는 10진 문자열. */
    val quantity: String,
    /** 없거나 비어 있으면 단위를 비교하지 않는다. */
    val unit: String? = null,
)

/** 비교할 EBOM 개정은 언제나 지정한다. JSON 배열의 null 행은 서비스가 400으로 거절한다. */
data class CadComparisonRequest(val bomRevisionId: String, val rows: List<CadComparisonRowInput?>)

/** DUPLICATE는 어느 한쪽에서라도 품번이 반복된 묶음이며 행을 짝짓거나 합치지 않는다. */
enum class CadComparisonStatus { MATCH, QUANTITY_DIFFERENCE, UNIT_DIFFERENCE, CAD_ONLY, EBOM_ONLY, DUPLICATE }

/** 품번, 수량, 단위는 요청의 원문이다. */
data class CadComparisonCadRow(val rowNumber: Int, val partNumber: String, val quantity: String, val unit: String?)

/** 저장된 EBOM 개정의 직접 라인 하나. 자품목 개정은 그 라인이 고정한 것이며 최신 개정이 아니다. */
data class CadComparisonEbomLine(
    /** 품번, 수량, 단위가 같은 라인도 구분하는 불변 계보 키. */
    val lineKey: String,
    val sortNo: Int,
    /** 저장된 품번의 원문. */
    val partNumber: String,
    val childPartRevisionId: String,
    val childPartRevisionLabel: String,
    val childPartIteration: Int,
    val quantity: String,
    val unit: String?,
    val note: String?,
)

/** [PdmNumbers.canonical]이 같은 품번 하나의 비교 결과. 대소문자만 다른 표기는 한 묶음이고 앞자리 0은 구분한다. */
data class CadComparisonGroup(
    /** 비교에 쓴 표기. 원문은 각 행에 있다. */
    val partNumber: String,
    val status: CadComparisonStatus,
    val cad: List<CadComparisonCadRow>,
    val ebom: List<CadComparisonEbomLine>,
)

/** CAD 부품 목록과 EBOM 개정의 직접 라인 비교. */
data class CadComparison(val bomId: String, val bomRevisionId: String, val rows: List<CadComparisonGroup>)

// ---- 문서 (B) ----

/** 저장 경로(storageKey)는 노출하지 않는다. */
data class DocumentFileView(val fileName: String, val sizeBytes: Long, val sha256: String, val mimeType: String?)

data class DocumentCheckoutView(val userId: String, val checkedOutAt: Instant, val baseRevisionId: String)

/** 요청자가 화면에서 본 체크아웃을 그대로 보낸다. 잠근 뒤의 값과 다르면 아무것도 풀지 않는다. */
data class DocumentCheckoutRecovery(
    val holderId: String,
    val baseRevisionId: String,
    val checkedOutAt: Instant,
    val reason: String,
    /** 요청자가 직접 입력한 문서 번호. */
    val confirmNumber: String,
)

data class DocumentView(
    val id: String,
    val number: String,
    val title: String,
    val ownerId: String,
    val revision: PdmRevisionView,
    val latestRevisionId: String,
    val file: DocumentFileView?,
    val checkout: DocumentCheckoutView?,
)

data class DocumentCreate(val number: String, val title: String)

data class DocumentPut(val title: String)

data class DocumentVersionView(val revision: PdmRevisionView, val file: DocumentFileView?)

// ---- 설계 변경 (B) ----

data class EcoItemInput(
    val entityType: String,
    val entityId: String,
    val fromRevisionId: String? = null,
    val toRevisionId: String,
)

data class EcoRevisionRef(val revisionId: String, val revisionLabel: String, val iteration: Int, val state: LifecycleState)

data class EcoItemView(
    val entityType: String,
    val entityId: String,
    val number: String,
    val name: String,
    /** BOM만 값이 있다. */
    val usage: BomUsage?,
    val from: EcoRevisionRef?,
    val to: EcoRevisionRef,
    /** [to] 개정에 체크인한 파일이 있는지. 문서가 아니거나 이 값을 기록하기 전의 상신 기록이면 null이다. */
    val fileAttached: Boolean? = null,
)

data class EcoView(
    val id: String,
    val number: String,
    val title: String,
    val reason: String?,
    val ownerId: String,
    val status: EcoStatus,
    val items: List<EcoItemView>,
    /** 진행 중이거나 마지막이었던 결재. /approvals/{id}로 조회한다. */
    val lastApprovalId: String?,
    val ecnId: String?,
    /** 이 ECO를 만든 ECR. ECR 없이 직접 만든 ECO는 null이다. 취소한 ECO도 원래 ECR을 그대로 보여 준다. */
    val ecrId: String?,
    /** 취소한 ECO만 값이 있다. */
    val cancellation: EcoCancellationView? = null,
)

data class EcoCancellationView(val reason: String, val cancelledBy: String, val cancelledAt: Instant)

data class EcoCancel(
    val reason: String,
    /** 요청자가 직접 입력한 ECO 번호. */
    val confirmNumber: String,
)

data class EcoCreate(val number: String, val title: String, val reason: String? = null)

/** DRAFT의 편집 필드와 대상 전체를 교체한다. */
data class EcoPut(val title: String, val reason: String? = null, val items: List<EcoItemInput>)

data class EcoSubmit(val approverIds: List<String>)

data class EcnView(
    val id: String,
    val number: String,
    val ecoId: String,
    val ecoNumber: String,
    val title: String,
    val issuedBy: String,
    val issuedAt: Instant,
    val items: List<EcoItemView>,
)

// ---- 변경 요청 ECR (B) ----

/** 이미 발행된 개정 하나를 가리킨다. */
data class EcrItemInput(val entityType: String, val entityId: String, val revisionId: String)

data class EcrItemView(
    val entityType: String,
    val entityId: String,
    val number: String,
    val name: String,
    /** BOM만 값이 있다. */
    val usage: BomUsage?,
    val revision: EcoRevisionRef,
)

data class EcrView(
    val id: String,
    val number: String,
    val title: String,
    val reason: String,
    val ownerId: String,
    val status: EcrStatus,
    /** ECR 초안의 개정 번호. 1에서 시작하고 반려·회수마다 1 오른다. 대상 개정과는 무관하다. */
    val draftRevision: Int,
    val items: List<EcrItemView>,
    /** 진행 중이거나 마지막이었던 결재. /approvals/{id}로 조회한다. */
    val lastApprovalId: String?,
    val ecoId: String?,
    val ecoNumber: String?,
    /** 연결한 ECO의 현재 상태. ECO의 진행은 ECR의 status를 바꾸지 않는다. */
    val ecoStatus: EcoStatus?,
    /** 이 ECR로 만들었다가 취소한 ECO. 취소한 순서다. */
    val cancelledEcos: List<EcrCancelledEco> = emptyList(),
)

data class EcrCancelledEco(val ecoId: String, val ecoNumber: String, val cancelledAt: Instant)

data class EcrCreate(val number: String, val title: String, val reason: String)

/** DRAFT의 편집 필드와 대상 전체를 교체한다. */
data class EcrPut(val title: String, val reason: String, val items: List<EcrItemInput>)

data class EcrSubmit(val approverIds: List<String>)

/** 승인된 ECR에서 만들 ECO의 번호. 제목과 사유는 ECR에서 복사한다. */
data class EcrEcoCreate(val number: String)
