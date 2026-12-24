package studio.plm.pdm.part

import org.springframework.stereotype.Component
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionService
import studio.plm.pdm.api.PdmOwnedTarget
import studio.plm.pdm.api.PdmReference
import studio.plm.pdm.api.PdmReferenceReader
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmReleaseTarget
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import studio.plm.pdm.shared.displayLabel

/** ECO 릴리스 대상 PART. 마스터만 잠그고 개정 상태 전이는 코디네이터가 한다. */
@Component
class PartReleaseTarget(
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
) : PdmReleaseTarget {
    override val entityType: String = PdmRefs.PART

    override fun lockAll(scopeId: String, entityIds: List<String>) {
        entityIds.forEach { id ->
            parts.findForUpdate(id, scopeId) ?: throw PlmException.notFound("품목을 찾을 수 없습니다.")
        }
    }

    override fun describe(scopeId: String, revisionIds: Set<String>): Map<String, ReleaseRevisionInfo> {
        if (revisionIds.isEmpty()) return emptyMap()
        val attributes = partRevisions.findAllById(revisionIds)
        val partsById = parts.findAllById(attributes.map { it.partId }.toSet()).associateBy { it.id }
        val coreRevisions = revisions.findAll(attributes.map { it.id })
        return attributes.mapNotNull { row ->
            val part = partsById[row.partId]?.takeIf { it.scopeId == scopeId } ?: return@mapNotNull null
            val core = coreRevisions[row.id] ?: return@mapNotNull null
            row.id to ReleaseRevisionInfo(
                entityType = entityType,
                entityId = part.id,
                number = part.number,
                name = row.name,
                revisionId = row.id,
                revisionLabel = core.revisionLabel,
                iteration = core.iteration,
                state = core.lifecycleState,
            )
        }.toMap()
    }

    override fun validate(scopeId: String, items: List<ReleaseItem>, plannedRevisionIds: Set<String>): List<Violation> = emptyList()
}

/** PART 참조 해석. 고정 개정이 없거나 다른 품목의 개정이면 null이며 최신본으로 대체하지 않는다. */
@Component
class PartReferenceReader(
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
) : PdmReferenceReader {
    override val entityType: String = PdmRefs.PART

    override fun find(entityId: String, revisionId: String?): PdmReference? {
        val part = parts.findById(entityId).orElse(null) ?: return null
        val owner = PdmRefs.ref(PdmRefs.PART, part.id)
        val selected = if (revisionId == null) {
            revisions.findLatest(owner) ?: return null
        } else {
            val row = partRevisions.findByIdAndPartId(revisionId, part.id) ?: return null
            revisions.find(row.id) ?: return null
        }
        partRevisions.findByIdAndPartId(selected.id, part.id) ?: return null
        return PdmReference(
            scopeId = part.scopeId,
            displayName = "${part.number} ${selected.displayLabel}",
            revisionId = selected.id,
        )
    }

    override fun findScopeIds(entityIds: Set<String>): Map<String, String> = parts.findAllById(entityIds).associate { it.id to it.scopeId }
}

/** 품목 소유자 변경. 개정 상태와 관계없이 바꿀 수 있다. */
@Component
class PdmPartOwnedTarget(private val parts: PdmPartRepository) : PdmOwnedTarget {
    override val entityType = PdmRefs.PART

    override fun findOwner(scopeId: String, entityId: String): String? = parts.findByIdAndScopeId(entityId, scopeId)?.ownerId

    override fun changeOwner(scopeId: String, entityId: String, ownerId: String) {
        val target = parts.findForUpdate(entityId, scopeId) ?: throw PlmException.notFound("품목을 찾을 수 없습니다.")
        target.ownerId = ownerId
    }
}
