package studio.plm.pdm.change

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.module.kotlin.readValue
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EntityManager
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.FlushMode
import org.hibernate.Session
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.approval.ApprovalRequestRepository
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.persistence.ImmutableEntity
import studio.plm.core.user.Actor
import studio.plm.pdm.api.EcoImpact
import studio.plm.pdm.api.EcoImpactEvidence
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.shared.PdmReleaseCoordinator

/** 상신할 때 고정한 영향 근거. 결재 요청마다 한 건이며 저장한 뒤에는 바꾸지 않는다. */
@Entity
@Table(name = "pdm_eco_impact")
class PdmEcoImpact(
    @Id
    @Column(name = "approval_id", nullable = false, length = 36, updatable = false)
    val approvalId: String,
    @Column(name = "eco_id", nullable = false, length = 36, updatable = false)
    val ecoId: String,
    /** [content]의 형식 번호. 형식을 호환되지 않게 바꾸면 올리고, 이미 저장된 근거는 옛 번호로 계속 읽는다. */
    @Column(name = "format_version", nullable = false, updatable = false)
    val formatVersion: Int,
    /** [EcoImpactContent]의 JSON. */
    @JdbcTypeCode(SqlTypes.LONGVARCHAR)
    @Column(name = "content", nullable = false, updatable = false)
    val content: String,
) : ImmutableEntity<String>() {
    override fun getId(): String = approvalId
}

interface PdmEcoImpactRepository : JpaRepository<PdmEcoImpact, String>

/** 저장 형식 1. 나중에 조립품의 이름을 다시 찾지 않도록 경로에 나오는 루트 품목 개정의 이름을 함께 둔다. */
internal data class EcoImpactContent(val impact: EcoImpact, val rootPartNames: Map<String, String>)

/**
 * ECO 영향 근거의 저장과 조회.
 *
 * 저장은 상신 트랜잭션 안에서만 한다. 고치거나 지우는 기능은 없고, 반려나 회수 뒤 다시 상신하면 새 결재 요청에 새 근거가 붙는다.
 */
@Service
class EcoImpactEvidenceService(
    private val access: PdmAccess,
    private val ecos: PdmEcoRepository,
    private val evidences: PdmEcoImpactRepository,
    private val requests: ApprovalRequestRepository,
    private val impacts: EcoImpactService,
    private val coordinator: PdmReleaseCoordinator,
    private val mapper: ObjectMapper,
    private val entities: EntityManager,
) {
    /** [approvalId]로 상신한 순간의 영향을 저장한다. 호출자가 범위와 ECO를 잠근 뒤에 부른다. */
    @Transactional(propagation = Propagation.MANDATORY)
    fun record(eco: PdmEco, approvalId: String) {
        val content = readOnly {
            val impact = impacts.impactOf(eco)
            EcoImpactContent(impact, rootPartNames(eco.scopeId, impact))
        }
        evidences.saveAndFlush(PdmEcoImpact(approvalId, eco.id, FORMAT_VERSION, mapper.writeValueAsString(content)))
    }

    /** 다른 ECO나 다른 범위의 결재는 404다. 근거를 저장하기 전에 상신한 결재는 [EcoImpactEvidence.impact]가 null이다. */
    @Transactional(readOnly = true)
    fun get(scopeId: String, ecoId: String, approvalId: String, actor: Actor): PdmItemResponse<EcoImpactEvidence> {
        val scope = access.requireRead(scopeId, actor)
        val eco = EntityIds.findCanonical(ecoId) { ecos.findByIdAndScopeId(it, scopeId) } ?: throw PlmException.notFound("ECO를 찾을 수 없습니다.")
        val request = EntityIds.findCanonical(approvalId) { requests.findById(it).orElse(null) }
            ?.takeIf { it.scopeRef == PdmRefs.scope(scopeId) && it.subjectRef.withoutRevision() == PdmRefs.ref(PdmRefs.ECO, eco.id) }
            ?: throw PlmException.notFound("이 ECO의 결재 요청을 찾을 수 없습니다.")
        val content = evidences.findById(request.id).orElse(null)?.let(::read)
        return PdmItemResponse(
            scope.version,
            EcoImpactEvidence(request.id, eco.id, request.submittedAt, content?.impact, content?.rootPartNames),
        )
    }

    private fun read(stored: PdmEcoImpact): EcoImpactContent {
        check(stored.formatVersion == FORMAT_VERSION) { "알 수 없는 영향 근거 형식입니다: ${stored.approvalId}" }
        return mapper.readValue(stored.content)
    }

    /**
     * [block]이 읽은 엔티티를 변경 감지에서 뺀다. 계산은 범위의 BOM을 많이 읽는데, 그대로 두면 질의마다 지금까지 읽은 것을 모두 다시 비교하느라
     * 범위를 잠근 시간이 길어진다. 상신이 바꾼 값은 먼저 반영하고 계산하므로 결과는 같다.
     */
    private fun <T> readOnly(block: () -> T): T {
        val session = entities.unwrap(Session::class.java)
        session.flush()
        val flushMode = session.hibernateFlushMode
        session.isDefaultReadOnly = true
        session.hibernateFlushMode = FlushMode.MANUAL
        try {
            return block()
        } finally {
            session.hibernateFlushMode = flushMode
            session.isDefaultReadOnly = false
        }
    }

    private fun rootPartNames(scopeId: String, impact: EcoImpact): Map<String, String> {
        val roots = impact.items.asSequence().flatMap { it.usedIn.orEmpty() }.flatMap { it.steps }
            .mapTo(mutableSetOf()) { ReleaseItem(PdmRefs.PART, it.rootPartId, null, it.rootPartRevisionId) }
        return coordinator.describe(scopeId, roots.toList()).mapValues { it.value.name }
    }

    private companion object {
        const val FORMAT_VERSION = 1
    }
}
