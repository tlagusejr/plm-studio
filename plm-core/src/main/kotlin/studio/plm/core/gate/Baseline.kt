package studio.plm.core.gate

import jakarta.persistence.Column
import jakarta.persistence.Embeddable
import jakarta.persistence.EmbeddedId
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.Immutable
import org.springframework.data.repository.Repository
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ScopeRef
import studio.plm.core.persistence.ImmutableEntity
import java.io.Serializable
import java.time.Instant
import java.util.Objects
import java.util.UUID

@Entity
@Immutable
@Table(name = "core_baseline")
class CoreBaseline(
    scope: ScopeRef,
    @Column(name = "label", nullable = false, length = 128)
    val label: String,
    @Column(name = "created_by", nullable = false, length = 36)
    val createdBy: String,
    @Column(name = "created_at", nullable = false)
    val createdAt: Instant,
    @Id
    @Column(name = "id", length = 36, nullable = false)
    private val id: String = UUID.randomUUID().toString(),
) : ImmutableEntity<String>() {
    @Column(name = "scope_module", nullable = false, length = 32)
    val scopeModule: String = scope.module

    @Column(name = "scope_id", nullable = false, length = 64)
    val scopeId: String = scope.id

    override fun getId(): String = id
}

/** core_baseline_item의 복합 PK. */
@Embeddable
class CoreBaselineItemId(
    @Column(name = "baseline_id", nullable = false, length = 36)
    val baselineId: String,
    @Column(name = "object_module", nullable = false, length = 32)
    val objectModule: String,
    @Column(name = "object_type", nullable = false, length = 64)
    val objectType: String,
    @Column(name = "object_id", nullable = false, length = 64)
    val objectId: String,
) : Serializable {
    override fun equals(other: Any?): Boolean = this === other ||
        (
            other is CoreBaselineItemId && baselineId == other.baselineId && objectModule == other.objectModule &&
                objectType == other.objectType && objectId == other.objectId
            )

    override fun hashCode(): Int = Objects.hash(baselineId, objectModule, objectType, objectId)

    override fun toString(): String = "$baselineId/$objectModule/$objectType/$objectId"

    private companion object {
        const val serialVersionUID = 1L
    }
}

@Entity
@Immutable
@Table(name = "core_baseline_item")
class CoreBaselineItem(
    @EmbeddedId
    private val id: CoreBaselineItemId,
    @Column(name = "revision_id", nullable = false, length = 36)
    val revisionId: String,
) : ImmutableEntity<CoreBaselineItemId>() {
    override fun getId(): CoreBaselineItemId = id

    fun toRef() = ExternalArtifactRef(id.objectModule, id.objectType, id.objectId, revisionId)
}

interface CoreBaselineRepository : Repository<CoreBaseline, String> {
    fun save(entity: CoreBaseline): CoreBaseline
    fun saveAndFlush(entity: CoreBaseline): CoreBaseline
    fun findById(id: String): CoreBaseline?
    fun countByScopeModuleAndScopeId(scopeModule: String, scopeId: String): Long
}

interface CoreBaselineItemRepository : Repository<CoreBaselineItem, CoreBaselineItemId> {
    fun saveAndFlush(entity: CoreBaselineItem): CoreBaselineItem
    fun <S : CoreBaselineItem> saveAllAndFlush(entities: Iterable<S>): List<S>
    fun findAllByIdBaselineId(baselineId: String): List<CoreBaselineItem>
}

data class BaselineView(
    val id: String,
    val scopeRef: ScopeRef,
    val label: String,
    val createdBy: String,
    val createdAt: Instant,
    val items: List<ExternalArtifactRef>,
)
