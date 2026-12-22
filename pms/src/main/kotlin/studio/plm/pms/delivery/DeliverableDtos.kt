package studio.plm.pms.delivery

import com.fasterxml.jackson.databind.JsonNode
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionView
import studio.plm.pms.api.DeliverableStatus
import java.time.Instant

/** GET/POST/PATCH 산출물 개정 응답. docs/openapi.yaml의 Revision과 필드가 같다. */
data class RevisionResponse(
    val id: String,
    val revNo: Int,
    val status: DeliverableStatus,
    val note: String?,
    val fileName: String,
    val sizeBytes: Long,
    val sha256: String,
    val mimeType: String?,
    val storageKey: String?,
    val createdBy: String,
    val createdAt: Instant,
)

fun RevisionView.toResponse(): RevisionResponse {
    val meta = requireNotNull(file) { "PMS 산출물 리비전에는 파일 메타가 필요합니다." }
    val number = revisionLabel.removePrefix("v").toIntOrNull() ?: error("PMS 리비전 라벨 형식이 아닙니다: $revisionLabel")
    return RevisionResponse(
        id = id,
        revNo = number,
        status = DeliverableStatus.from(lifecycleState),
        note = note,
        fileName = meta.fileName,
        sizeBytes = meta.sizeBytes,
        sha256 = meta.sha256,
        mimeType = meta.mimeType,
        storageKey = meta.storageKey,
        createdBy = createdBy,
        createdAt = createdAt,
    )
}

/** GET/POST/PATCH 산출물 응답. docs/openapi.yaml의 Deliverable과 필드가 같다. */
data class DeliverableResponse(
    val id: String,
    val gateId: String,
    val title: String,
    val ownerId: String,
    val required: Boolean,
    val currentRevision: RevisionResponse?,
    val activeRequestId: String?,
)

fun Deliverable.toResponse(currentRevision: RevisionResponse?) = DeliverableResponse(
    id = id,
    gateId = gateId,
    title = title,
    ownerId = ownerId,
    required = required,
    currentRevision = currentRevision,
    activeRequestId = activeRequestId,
)

/** POST 산출물 슬롯 등록. */
data class DeliverableCreateRequest(
    val gateId: String,
    val title: String,
    val ownerId: String,
    val required: Boolean,
)

/** POST 새 개정. 파일 메타만 받으며 실파일은 저장하지 않는다. */
data class RevisionCreateRequest(
    val note: String? = null,
    val fileName: String,
    val sizeBytes: Long,
    val sha256: String,
    val mimeType: String? = null,
    val storageKey: String? = null,
)

/** POST 산출물 개정 상신. 게이트 상신과 같은 본문이다. */
data class SubmitRequest(val approverIds: List<String>)

/**
 * PATCH 산출물 슬롯. 보낸 필드만 바꾸므로 필드별로 존재 여부를 따로 기록한다.
 *
 * 스키마상 title·ownerId·required는 nullable이 아니므로 명시적 null은 400이다.
 */
data class DeliverablePatch(
    val title: String? = null,
    val titleSet: Boolean = false,
    val ownerId: String? = null,
    val ownerIdSet: Boolean = false,
    val required: Boolean? = null,
    val requiredSet: Boolean = false,
) {
    val hasAny: Boolean get() = titleSet || ownerIdSet || requiredSet

    companion object {
        fun parse(node: JsonNode): DeliverablePatch {
            if (!node.isObject) {
                throw PlmException.invalidInput(
                    "입력값을 확인하세요.",
                    Violation(ViolationCode.INVALID_FORMAT, "요청 본문은 JSON 객체여야 합니다."),
                )
            }
            var patch = DeliverablePatch()
            if (node.has("title")) patch = patch.copy(title = requiredText(node.get("title"), "title"), titleSet = true)
            if (node.has("ownerId")) patch = patch.copy(ownerId = requiredText(node.get("ownerId"), "ownerId"), ownerIdSet = true)
            if (node.has("required")) patch = patch.copy(required = requiredBoolean(node.get("required"), "required"), requiredSet = true)
            if (!patch.hasAny) {
                throw PlmException.invalidInput(ViolationCode.REQUIRED, "body", "변경할 필드를 하나 이상 보내야 합니다.")
            }
            return patch
        }

        private fun requiredText(node: JsonNode?, field: String): String {
            if (node == null || node.isNull) throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "필수 값입니다.")
            if (!node.isTextual) throw format(field)
            return node.asText()
        }

        private fun requiredBoolean(node: JsonNode?, field: String): Boolean {
            if (node == null || node.isNull) throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "필수 값입니다.")
            if (!node.isBoolean) throw format(field)
            return node.asBoolean()
        }

        private fun format(field: String) =
            PlmException.invalidInput("입력값을 확인하세요.", Violation(ViolationCode.INVALID_FORMAT, "값의 형식이 올바르지 않습니다.", field))
    }
}
