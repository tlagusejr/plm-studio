package studio.plm.pdm.vault

import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.PdmMembershipGuard
import studio.plm.pdm.api.PdmOwnedTarget
import studio.plm.pdm.api.PdmReference
import studio.plm.pdm.api.PdmReferenceReader
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmReleaseTarget
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import studio.plm.pdm.shared.PdmPolicies

/**
 * 문서 릴리스 대상. 마스터는 ID 오름차순으로 잠그고 활성 체크아웃 중인 문서의 릴리스는 거절한다(최신·상태는 코디네이터가 검사).
 *
 * 파일 필수를 켠 범위에서는 파일 없는 개정도 거절한다. 상신과 최종 승인이 같은 검사를 거치므로 오류도 같다.
 */
@Component
class DocumentReleaseTarget(
    private val documents: PdmDocumentRepository,
    private val checkouts: PdmDocumentCheckoutRepository,
    private val revisions: RevisionService,
    private val policies: PdmPolicies,
) : PdmReleaseTarget {
    override val entityType: String = PdmRefs.DOCUMENT

    override fun lockAll(scopeId: String, entityIds: List<String>) {
        entityIds.sorted().forEach { id ->
            documents.findByIdAndScopeIdForUpdate(id, scopeId) ?: throw PlmException.notFound("릴리스 대상 문서를 찾을 수 없습니다.")
        }
    }

    override fun describe(scopeId: String, revisionIds: Set<String>): Map<String, ReleaseRevisionInfo> {
        val found = revisions.findAll(revisionIds).values.filter {
            it.ownerRef.module == ModuleCodes.PDM && it.ownerRef.entityType == PdmRefs.DOCUMENT
        }
        val byId = documents.findAllById(found.map { it.ownerRef.entityId }.distinct()).filter { it.scopeId == scopeId }.associateBy { it.id }
        return found.mapNotNull { revision ->
            val doc = byId[revision.ownerRef.entityId] ?: return@mapNotNull null
            revision.id to ReleaseRevisionInfo(
                PdmRefs.DOCUMENT, doc.id, doc.number, doc.title, revision.id,
                revision.revisionLabel, revision.iteration, revision.lifecycleState,
            )
        }.toMap()
    }

    override fun validate(scopeId: String, items: List<ReleaseItem>, plannedRevisionIds: Set<String>): List<Violation> {
        if (items.isEmpty()) return emptyList()
        val open = checkouts.findAllByDocumentIdIn(items.map { it.entityId }.distinct()).mapTo(mutableSetOf()) { it.documentId }
        val checkedOut = items.filter { it.entityId in open }.map { item ->
            Violation(
                ViolationCode.MEMBER_HAS_CHECKOUTS,
                "체크아웃 중인 문서는 릴리스할 수 없습니다.",
                "items",
                item.entityId,
            )
        }
        return checkedOut + missingFiles(scopeId, items)
    }

    /** ECO가 고정한 개정을 본다. 최신 개정이나 이전 개정의 파일로 대신하지 않는다. */
    private fun missingFiles(scopeId: String, items: List<ReleaseItem>): List<Violation> {
        if (!policies.documentFileRequired(scopeId)) return emptyList()
        val pinned = revisions.findAll(items.map { it.toRevisionId })
        return items.filter { pinned[it.toRevisionId]?.file == null }.map { item ->
            Violation(
                ViolationCode.DOCUMENT_FILE_REQUIRED,
                "체크인한 파일이 없는 문서 개정은 릴리스할 수 없습니다. 파일을 체크인하거나 대상에서 빼세요.",
                "items",
                item.entityId,
            )
        }
    }
}

/** 고정 개정이 없거나 다른 문서의 개정이면 null이다. 최신본으로 대체하지 않는다. */
@Component
class DocumentReferenceReader(
    private val documents: PdmDocumentRepository,
    private val revisions: RevisionService,
) : PdmReferenceReader {
    override val entityType: String = PdmRefs.DOCUMENT

    override fun find(entityId: String, revisionId: String?): PdmReference? {
        val doc = documents.findById(entityId).orElse(null) ?: return null
        val owner = PdmRefs.ref(PdmRefs.DOCUMENT, doc.id)
        val revision = if (revisionId == null) {
            revisions.findLatest(owner)
        } else {
            revisions.find(revisionId)?.takeIf { it.ownerRef.withoutRevision() == owner }
        } ?: return null
        return PdmReference(doc.scopeId, "${doc.number} ${doc.title}", revision.id)
    }
}

/** 문서별 최신 개정이 작성 중이거나 결재 중인 초안과 체크아웃이 남은 멤버의 해제·권한 축소를 막는다. */
@Component
class DocumentMembershipGuard(
    private val documents: PdmDocumentRepository,
    private val checkouts: PdmDocumentCheckoutRepository,
    private val revisions: RevisionService,
) : PdmMembershipGuard {
    override fun blockers(scopeId: String, userId: String): List<Violation> = buildList {
        if (checkouts.countByScopeIdAndUserId(scopeId, userId) > 0) {
            add(Violation(ViolationCode.MEMBER_HAS_CHECKOUTS, "체크아웃한 문서가 남아 있습니다.", "userId", userId))
        }
        val owned = documents.findAllByScopeIdAndOwnerId(scopeId, userId)
        val latest = if (owned.isEmpty()) emptyMap() else revisions.findLatest(ModuleCodes.PDM, PdmRefs.DOCUMENT, owned.map { it.id })
        if (latest.values.any { it.lifecycleState in ACTIVE_STATES }) {
            add(Violation(ViolationCode.MEMBER_HAS_DRAFTS, "작성 중인 문서가 남아 있습니다.", "userId", userId))
        }
    }

    private companion object {
        val ACTIVE_STATES = setOf(LifecycleState.IN_WORK, LifecycleState.IN_REVIEW)
    }
}

/** 문서 소유자 변경. 다른 사람이 체크아웃한 상태여도 바꿀 수 있고 체크아웃은 그대로 둔다. */
@Component
class PdmDocumentOwnedTarget(private val documents: PdmDocumentRepository, private val vault: DocumentStorage) : PdmOwnedTarget {
    override val entityType = PdmRefs.DOCUMENT

    override fun findOwner(scopeId: String, entityId: String): String? = documents.findByIdAndScopeId(entityId, scopeId)?.ownerId

    override fun changeOwner(scopeId: String, entityId: String, ownerId: String) {
        vault.requireWritable(listOf(entityId))
        val target = documents.findByIdAndScopeIdForUpdate(entityId, scopeId) ?: throw PlmException.notFound("문서를 찾을 수 없습니다.")
        target.ownerId = ownerId
    }
}
