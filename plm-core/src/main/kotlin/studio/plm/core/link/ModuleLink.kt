package studio.plm.core.link

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.Actor

enum class PinPolicy {
    /** 해석 시점의 최신본. 저장된 리비전이 없다. */
    LATEST,

    /** 저장한 리비전만 허용한다. */
    PINNED,
}

@Entity
@Table(name = "core_module_link")
class CoreModuleLink(
    source: ExternalArtifactRef,
    @Column(name = "relation", nullable = false, length = 32, updatable = false)
    val relation: String,
    target: ExternalArtifactRef,
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "pin_policy", nullable = false, length = 16, updatable = false)
    val pinPolicy: PinPolicy,
) : VersionedEntity() {
    @Column(name = "source_module", nullable = false, length = 32, updatable = false)
    val sourceModule: String = source.module

    @Column(name = "source_type", nullable = false, length = 64, updatable = false)
    val sourceType: String = source.entityType

    @Column(name = "source_id", nullable = false, length = 64, updatable = false)
    val sourceId: String = source.entityId

    @Column(name = "target_module", nullable = false, length = 32, updatable = false)
    val targetModule: String = target.module

    @Column(name = "target_type", nullable = false, length = 64, updatable = false)
    val targetType: String = target.entityType

    @Column(name = "target_id", nullable = false, length = 64, updatable = false)
    val targetId: String = target.entityId

    @Column(name = "target_revision_id", length = 64, updatable = false)
    val targetRevisionId: String? = target.revisionId

    val sourceRef: ExternalArtifactRef get() = ExternalArtifactRef(sourceModule, sourceType, sourceId)

    /** PINNED이면 고정 리비전을 포함하고 LATEST이면 revisionId가 null이다. */
    val targetRef: ExternalArtifactRef get() = ExternalArtifactRef(targetModule, targetType, targetId, targetRevisionId)
}

interface CoreModuleLinkRepository : JpaRepository<CoreModuleLink, String> {
    @Query(
        """
        select l from CoreModuleLink l
        where l.sourceModule = :module and l.sourceType = :type and l.sourceId in :ids
        order by l.createdAt, l.id
        """,
    )
    fun findBySources(module: String, type: String, ids: Collection<String>): List<CoreModuleLink>
}

/** GET P/links 항목. target.revisionId는 해석된 리비전이다. */
data class ModuleLinkView(
    val id: String,
    val source: ExternalArtifactRef,
    val target: ExternalArtifactRef,
    val relation: String,
    val pinPolicy: PinPolicy,
)

/** 참조 해석 결과. 부재와 권한 거부를 구분하되 어느 쪽도 최신본으로 대체하지 않는다. */
sealed interface ObjectRefResolution {
    data class Resolved(val ref: ExternalArtifactRef, val displayName: String) : ObjectRefResolution

    data object NotFound : ObjectRefResolution

    data object Forbidden : ObjectRefResolution
}

/**
 * 대상 모듈이 등록하는 참조 해석 SPI. 모듈당 하나만 등록한다.
 *
 * - `ref.revisionId`가 null이면 해석 시점의 최신본을 찾는다. 리비전이 없는 유형은 null로 둔다.
 * - 값이 있으면 그 리비전이 해당 객체 소속인지 확인하고 같은 revisionId를 돌려준다.
 * - 행위자의 접근 권한이 없으면 [ObjectRefResolution.Forbidden]이다.
 */
interface ObjectRefResolver {
    val module: String

    fun resolve(ref: ExternalArtifactRef, actor: Actor): ObjectRefResolution
}
