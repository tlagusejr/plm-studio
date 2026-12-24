package studio.plm.pdm.bom

import jakarta.persistence.Column
import jakarta.persistence.Embeddable
import jakarta.persistence.EmbeddedId
import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.springframework.data.jpa.repository.JpaRepository
import studio.plm.core.persistence.ImmutableEntity
import java.io.Serializable
import java.util.Objects

/** MBOM 개정이 고정한 원본 EBOM 개정. 개정마다 하나이며 바꾸지 않는다. */
@Entity
@Table(name = "pdm_mbom_source")
class PdmMbomSource(
    @Id
    @Column(name = "mbom_revision_id", nullable = false, length = 36)
    val mbomRevisionId: String,
    @Column(name = "ebom_revision_id", nullable = false, length = 36)
    val ebomRevisionId: String,
) : ImmutableEntity<String>() {
    override fun getId(): String = mbomRevisionId
}

@Embeddable
class PdmMbomLineMapId(
    @Column(name = "mbom_revision_id", nullable = false, length = 36)
    val mbomRevisionId: String,
    @Column(name = "mbom_line_key", nullable = false, length = 36)
    val mbomLineKey: String,
    @Column(name = "ebom_line_key", nullable = false, length = 36)
    val ebomLineKey: String,
) : Serializable {
    override fun equals(other: Any?): Boolean = this === other ||
        (
            other is PdmMbomLineMapId && mbomRevisionId == other.mbomRevisionId && mbomLineKey == other.mbomLineKey &&
                ebomLineKey == other.ebomLineKey
            )

    override fun hashCode(): Int = Objects.hash(mbomRevisionId, mbomLineKey, ebomLineKey)

    private companion object {
        const val serialVersionUID = 1L
    }
}

/** MBOM 행과 원본 EBOM 행의 대응. 원본 개정은 [PdmMbomSource]와 같아야 하며 FK가 강제한다. */
@Entity
@Table(name = "pdm_mbom_line_map")
class PdmMbomLineMap(
    @EmbeddedId
    private val id: PdmMbomLineMapId,
    @Column(name = "ebom_revision_id", nullable = false, length = 36)
    val ebomRevisionId: String,
) : ImmutableEntity<PdmMbomLineMapId>() {
    override fun getId(): PdmMbomLineMapId = id
}

interface PdmMbomSourceRepository : JpaRepository<PdmMbomSource, String>

interface PdmMbomLineMapRepository : JpaRepository<PdmMbomLineMap, PdmMbomLineMapId> {
    fun findAllByIdMbomRevisionId(mbomRevisionId: String): List<PdmMbomLineMap>
}
