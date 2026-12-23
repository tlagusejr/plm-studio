package studio.plm.pms.gate

import jakarta.persistence.*
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.stereotype.Service
import studio.plm.core.common.EntityIds
import studio.plm.core.common.PlmException
import studio.plm.core.persistence.ImmutableEntity
import studio.plm.core.persistence.VersionedEntity
import studio.plm.pms.api.*
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

@Entity
@Table(name = "pms_gate")
class Gate(
    val projectId: String,
    val seq: Int,
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    val stage: GateStage,
    val dueDate: LocalDate,
) : VersionedEntity() {
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    var status = if (seq == 1) GateStatus.OPEN else GateStatus.LOCKED
    var activeRequestId: String? = null
    var passedAt: Instant? = null
    var baselineId: String? = null
}

@Entity
@Table(name = "pms_gate_evidence")
class GateEvidence(val requestId: String, val deliverableId: String, val revisionId: String) : ImmutableEntity<String>() {
    @Id
    @Column(name = "id")
    private val key = UUID.randomUUID().toString()
    override fun getId() = key
}

interface GateRepository : JpaRepository<Gate, String> {
    fun findByProjectIdAndSeq(projectId: String, seq: Int): Gate?
    fun findAllByProjectIdOrderBySeq(projectId: String): List<Gate>
}

interface EvidenceRepository : JpaRepository<GateEvidence, String> {
    fun findAllByRequestId(requestId: String): List<GateEvidence>
}

@Service
class GateAccessService(private val gates: GateRepository) : GateAccess {
    fun get(projectId: String, id: String) =
        id.takeIf(EntityIds::isCanonical)?.let { gates.findById(it).orElse(null) }?.takeIf { it.projectId == projectId } ?: throw PlmException.notFound()

    override fun requireGate(projectId: String, gateId: String) = get(projectId, gateId).run {
        GateView(id, projectId, seq, stage, status, dueDate, activeRequestId)
    }
}
