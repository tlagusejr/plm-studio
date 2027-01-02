package studio.plm.pdm.vault

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.pdm.api.DocumentCheckoutRecovery
import studio.plm.pdm.api.DocumentView
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.api.PdmWriteResponse
import studio.plm.pdm.shared.PdmPolicies
import studio.plm.pdm.shared.requireConfirmedNumber
import studio.plm.pdm.shared.requireRecoveryReason

/**
 * 범위 MANAGER가 다른 사람이 남긴 체크아웃 한 건을 푼다.
 *
 * 체크아웃 행만 지운다. 개정·파일·소유자·멤버 역할은 바꾸지 않으며, 서버에 올리지 않은 작업은 원래 사용자의 PC에 그대로 있다.
 * 요청이 가리킨 보유자·기준 개정·시각이 잠근 뒤의 값과 모두 같아야 한다.
 */
@Service
class CheckoutRecoveryService(
    private val access: PdmAccess,
    private val policies: PdmPolicies,
    private val documents: PdmDocumentRepository,
    private val checkouts: PdmDocumentCheckoutRepository,
    private val revisions: RevisionService,
    private val audit: AuditLogService,
    private val vault: DocumentStorage,
    private val views: DocumentService,
) {
    @Transactional
    fun recover(
        scopeId: String,
        documentId: String,
        actor: Actor,
        expected: Long,
        input: DocumentCheckoutRecovery,
    ): PdmWriteResponse<DocumentView> {
        access.lockForWrite(scopeId, actor, expected) { locked ->
            EntityIds.findCanonical(documentId) { documents.findByIdAndScopeId(it, scopeId) } ?: throw notFound()
            if (locked.role != PdmRole.MANAGER) throw PlmException.forbidden("이 범위의 MANAGER만 다른 사람의 체크아웃을 풀 수 있습니다.")
            if (!policies.checkoutRecovery(scopeId)) throw PlmException.forbidden("이 범위에서는 체크아웃 복구를 사용하지 않습니다.")
        }
        val reason = requireRecoveryReason(input.reason)
        vault.requireWritable(listOf(documentId))
        val doc = documents.findByIdAndScopeIdForUpdate(documentId, scopeId) ?: throw notFound()
        val owner = PdmRefs.ref(PdmRefs.DOCUMENT, doc.id)
        val latest = revisions.findLatest(owner) ?: throw PlmException.notFound("문서 개정을 찾을 수 없습니다.")
        revisions.lockAll(listOf(latest.id))
        requireConfirmedNumber(input.confirmNumber, doc.number)
        val checkout = checkouts.findByDocumentId(doc.id) ?: throw PlmException.invalidTransition("체크아웃 상태가 아닙니다.")
        if (checkout.userId == actor.userId) throw PlmException.invalidTransition("본인의 체크아웃은 체크아웃 취소로 푸세요.")
        if (checkout.userId != input.holderId || checkout.baseRevisionId != input.baseRevisionId || checkout.checkedOutAt != input.checkedOutAt) {
            throw PlmException(ErrorCode.STALE_VERSION, "체크아웃 상태가 바뀌었습니다. 다시 조회한 뒤 확인하세요.")
        }
        checkouts.delete(checkout)
        checkouts.flush()
        audit.record(
            actor.userId, PdmRefs.scope(scopeId), owner, "PDM_DOCUMENT_CHECKOUT_RECOVERED",
            beforeState = "holder=${checkout.userId} baseRevision=${checkout.baseRevisionId} checkedOutAt=${checkout.checkedOutAt}",
            afterState = "reason=$reason",
        )
        val version = access.finishWrite(scopeId)
        return PdmWriteResponse(scopeId, version, views.get(scopeId, doc.id, null, actor).item)
    }

    private fun notFound() = PlmException.notFound("문서를 찾을 수 없습니다.")
}

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/documents")
class CheckoutRecoveryController(private val service: CheckoutRecoveryService) {
    @PostMapping("/{documentId}/recover-checkout")
    fun recover(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: DocumentCheckoutRecovery,
    ) = service.recover(scopeId, documentId, actor, expected.value, input)
}
