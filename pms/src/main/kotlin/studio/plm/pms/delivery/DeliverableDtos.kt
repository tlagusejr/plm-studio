package studio.plm.pms.delivery

import com.fasterxml.jackson.databind.JsonNode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionView
import studio.plm.pms.api.DeliverableStatus
import studio.plm.pms.api.PatchFields
import studio.plm.pms.api.emptyPatch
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
            val fields = PatchFields(node, ::missing)
            val patch = DeliverablePatch(
                title = fields.text("title"),
                titleSet = fields.has("title"),
                ownerId = fields.text("ownerId"),
                ownerIdSet = fields.has("ownerId"),
                required = fields.boolean("required"),
                requiredSet = fields.has("required"),
            )
            if (!patch.hasAny) throw emptyPatch()
            return patch
        }

        private fun missing(field: String) = PlmException.invalidInput(ViolationCode.REQUIRED, field, "필수 값입니다.")
    }
}
