package studio.plm.pdm.bom

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.UserWorkRow
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.shared.LATEST_IS_OPEN
import java.math.BigDecimal

/** BOM 뷰. 루트 품목과 용도(현재 EBOM만 생성)의 조합이 하나의 뷰다. */
@Entity
@Table(name = "pdm_bom_view")
class PdmBomView(
    @Column(name = "scope_id", nullable = false, length = 36, updatable = false)
    val scopeId: String,
    @Column(name = "root_part_id", nullable = false, length = 36, updatable = false)
    val rootPartId: String,
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    @Column(name = "usage_code", nullable = false, length = 16, updatable = false)
    val usage: BomUsage,
    ownerId: String,
) : VersionedEntity() {
    @Column(name = "owner_id", nullable = false, length = 36)
    var ownerId: String = ownerId
        internal set
}

/** BOM 개정. id는 core_revision.id와 같고 고정한 루트 품목 개정을 가리킨다. */
@Entity
@Table(name = "pdm_bom_revision")
class PdmBomRevision(
    id: String,
    @Column(name = "bom_id", nullable = false, length = 36, updatable = false)
    val bomId: String,
    @Column(name = "root_part_id", nullable = false, length = 36, updatable = false)
    val rootPartId: String,
    @Column(name = "root_part_revision_id", nullable = false, length = 36)
    var rootPartRevisionId: String,
) : VersionedEntity(id)

/** BOM 라인. line_key는 개정을 넘어 유지되는 불변 계보 키이며 자품목과 하위 BOM 개정을 고정한다. */
@Entity
@Table(name = "pdm_bom_line")
class PdmBomLine(
    @Column(name = "bom_revision_id", nullable = false, length = 36, updatable = false)
    val bomRevisionId: String,
    @Column(name = "line_key", nullable = false, length = 36, updatable = false)
    val lineKey: String,
    @Column(name = "sort_no", nullable = false)
    var sortNo: Int,
    @Column(name = "child_part_id", nullable = false, length = 36)
    var childPartId: String,
    @Column(name = "child_part_revision_id", nullable = false, length = 36)
    var childPartRevisionId: String,
    @Column(name = "child_bom_revision_id", length = 36)
    var childBomRevisionId: String?,
    @Column(name = "quantity", nullable = false, precision = 18, scale = 6)
    var quantity: BigDecimal,
    @Column(name = "unit", nullable = false, length = 16)
    var unit: String,
    @Column(name = "note", length = 1000)
    var note: String?,
) : VersionedEntity() {
    /** 다른 개정에 넣을 새 행. 개정 사이에 라인을 옮길 때는 모두 이 함수를 쓰고, 열을 더하면 여기에도 더한다. */
    internal fun copyTo(bomRevisionId: String, lineKey: String) = PdmBomLine(
        bomRevisionId = bomRevisionId,
        lineKey = lineKey,
        sortNo = sortNo,
        childPartId = childPartId,
        childPartRevisionId = childPartRevisionId,
        childBomRevisionId = childBomRevisionId,
        quantity = quantity,
        unit = unit,
        note = note,
    )
}

/** 순환 검사에 쓰는 라인의 연결만 담은 읽기 전용 투영. */
data class BomEdge(
    val bomRevisionId: String,
    val rootPartId: String,
    val childPartId: String,
    val childBomRevisionId: String?,
)

interface PdmBomViewRepository : JpaRepository<PdmBomView, String> {
    fun findByIdAndScopeId(id: String, scopeId: String): PdmBomView?

    fun findAllByScopeId(scopeId: String): List<PdmBomView>

    /** 목록 순서(루트 품번, ID). 쪽 조회와 같은 순서가 되도록 DB에서 정렬한다. */
    @Query("select b from PdmBomView b, PdmPart p where b.scopeId = :scopeId and p.id = b.rootPartId order by p.number, b.id")
    fun findAllInListOrder(@Param("scopeId") scopeId: String): List<PdmBomView>

    @Query("select b.id from PdmBomView b where b.scopeId = :scopeId and b.usage = :usage")
    fun findIdsByScopeId(@Param("scopeId") scopeId: String, @Param("usage") usage: BomUsage): List<String>

    fun findAllByScopeIdAndOwnerId(scopeId: String, ownerId: String): List<PdmBomView>

    /** 최신 개정이 작성 중이거나 결재 중인 소유 BOM. EBOM과 MBOM을 함께 센다. */
    @Query(
        """
        select count(b) from PdmBomView b, CoreRevision r
        where b.ownerId = :ownerId and r.ownerModule = 'PDM' and r.ownerType = 'BOM' and r.ownerId = b.id and $LATEST_IS_OPEN
        """,
    )
    fun countUnreleasedOwned(ownerId: String): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(b.id, b.scopeId, concat(p.number, case when b.usage = studio.plm.pdm.api.BomUsage.MBOM
          then ' MBOM' else ' EBOM' end), s.code)
        from PdmBomView b, CoreRevision r, PdmPart p, PdmScope s
        where p.id = b.rootPartId and s.id = b.scopeId
          and b.ownerId = :ownerId and r.ownerModule = 'PDM' and r.ownerType = 'BOM' and r.ownerId = b.id and $LATEST_IS_OPEN
        order by p.number, b.usage, s.code, b.id
        """,
    )
    fun findUnreleasedOwned(ownerId: String, limit: Limit): List<UserWorkRow>

    fun existsByScopeIdAndRootPartIdAndUsage(scopeId: String, rootPartId: String, usage: BomUsage): Boolean

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select b from PdmBomView b where b.id = :id and b.scopeId = :scopeId")
    fun findForUpdate(@Param("id") id: String, @Param("scopeId") scopeId: String): PdmBomView?
}

interface PdmBomRevisionRepository : JpaRepository<PdmBomRevision, String> {
    fun findByIdAndBomId(id: String, bomId: String): PdmBomRevision?

    @Query(
        """
        select r from PdmBomRevision r, PdmBomView b
        where r.bomId = b.id and b.scopeId = :scopeId and r.id in :ids
        """,
    )
    fun findAllInScopeByIds(@Param("scopeId") scopeId: String, @Param("ids") ids: Collection<String>): List<PdmBomRevision>

    @Query(
        """
        select r from PdmBomRevision r, PdmBomView b
        where r.bomId = b.id and b.scopeId = :scopeId and b.usage = :usage
        """,
    )
    fun findAllInScope(@Param("scopeId") scopeId: String, @Param("usage") usage: BomUsage): List<PdmBomRevision>
}

interface PdmBomLineRepository : JpaRepository<PdmBomLine, String> {
    fun findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(bomRevisionId: String): List<PdmBomLine>

    fun findAllByBomRevisionIdIn(bomRevisionIds: Collection<String>): List<PdmBomLine>

    fun existsByChildBomRevisionId(childBomRevisionId: String): Boolean

    @Query(
        """
        select distinct new studio.plm.pdm.bom.BomEdge(l.bomRevisionId, r.rootPartId, l.childPartId, l.childBomRevisionId)
        from PdmBomLine l, PdmBomRevision r
        where l.bomRevisionId = r.id and r.id in :bomRevisionIds
        """,
    )
    fun findEdges(@Param("bomRevisionIds") bomRevisionIds: Collection<String>): List<BomEdge>

    @Query(
        """
        select distinct new studio.plm.pdm.bom.BomEdge(l.bomRevisionId, r.rootPartId, l.childPartId, l.childBomRevisionId)
        from PdmBomLine l, PdmBomRevision r, PdmBomView v
        where l.bomRevisionId = r.id and r.bomId = v.id and v.scopeId = :scopeId
        """,
    )
    fun findEdgesInScope(@Param("scopeId") scopeId: String): List<BomEdge>

    @Query(
        """
        select distinct new studio.plm.pdm.bom.BomEdge(l.bomRevisionId, r.rootPartId, l.childPartId, l.childBomRevisionId)
        from PdmBomLine l, PdmBomRevision r, PdmBomView v
        where l.bomRevisionId = r.id and r.bomId = v.id and v.scopeId = :scopeId and v.usage = :usage
        """,
    )
    fun findEdgesInScopeByUsage(@Param("scopeId") scopeId: String, @Param("usage") usage: BomUsage): List<BomEdge>

    @Query(
        """
        select l from PdmBomLine l, PdmBomRevision r, PdmBomView v
        where l.bomRevisionId = r.id and r.bomId = v.id and v.scopeId = :scopeId and v.usage = :usage
        """,
    )
    fun findAllInScope(@Param("scopeId") scopeId: String, @Param("usage") usage: BomUsage): List<PdmBomLine>
}
