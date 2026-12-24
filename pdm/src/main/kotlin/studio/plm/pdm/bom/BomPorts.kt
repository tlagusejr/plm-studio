package studio.plm.pdm.bom

import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.UserService
import studio.plm.pdm.api.BomCreate
import studio.plm.pdm.api.BomLineInput
import studio.plm.pdm.api.BomPut
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.PartCreate
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmDemoContributor
import studio.plm.pdm.api.PdmDemoFixtures
import studio.plm.pdm.api.PdmMembershipGuard
import studio.plm.pdm.api.PdmOwnedTarget
import studio.plm.pdm.api.PdmReference
import studio.plm.pdm.api.PdmReferenceReader
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmReleaseTarget
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.api.ReleaseRevisionInfo
import studio.plm.pdm.part.PartService
import studio.plm.pdm.part.PdmPartRepository
import studio.plm.pdm.part.PdmPartRevisionRepository
import studio.plm.pdm.shared.PdmScopeRepository
import studio.plm.pdm.shared.displayLabel

/** ECO 릴리스 대상 BOM. 유형 고유 검증은 고정한 루트·자품목·하위 BOM 개정의 발행 여부다. MBOM에는 [MbomStructure]의 조건을 더한다. */
@Component
class BomReleaseTarget(
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val parts: PdmPartRepository,
    private val partRevisions: PdmPartRevisionRepository,
    private val revisions: RevisionService,
    mbomSources: PdmMbomSourceRepository,
) : PdmReleaseTarget {
    private val mboms = MbomStructure(boms, bomRevisions, lines, mbomSources, revisions)

    override val entityType: String = PdmRefs.BOM

    override fun lockAll(scopeId: String, entityIds: List<String>) {
        entityIds.forEach { id ->
            boms.findForUpdate(id, scopeId) ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")
        }
    }

    override fun describe(scopeId: String, revisionIds: Set<String>): Map<String, ReleaseRevisionInfo> {
        if (revisionIds.isEmpty()) return emptyMap()
        val rows = bomRevisions.findAllInScopeByIds(scopeId, revisionIds)
        val coreRevisions = revisions.findAll(rows.map { it.id })
        val partsById = parts.findAllById(rows.map { it.rootPartId }.toSet()).associateBy { it.id }
        val attributes = partRevisions.findAllById(rows.map { it.rootPartRevisionId }.toSet()).associateBy { it.id }
        val usages = boms.findAllById(rows.map { it.bomId }.toSet()).associate { it.id to it.usage }
        return rows.mapNotNull { row ->
            val core = coreRevisions[row.id] ?: return@mapNotNull null
            val part = partsById[row.rootPartId] ?: return@mapNotNull null
            row.id to ReleaseRevisionInfo(
                entityType = entityType,
                entityId = row.bomId,
                number = part.number,
                name = attributes[row.rootPartRevisionId]?.name ?: part.number,
                revisionId = row.id,
                revisionLabel = core.revisionLabel,
                iteration = core.iteration,
                state = core.lifecycleState,
                usage = usages[row.bomId],
            )
        }.toMap()
    }

    override fun validate(scopeId: String, items: List<ReleaseItem>, plannedRevisionIds: Set<String>): List<Violation> {
        val violations = mutableListOf<Violation>()
        items.forEach { item ->
            val bom = boms.findByIdAndScopeId(item.entityId, scopeId)
            val row = if (bom == null) null else bomRevisions.findByIdAndBomId(item.toRevisionId, item.entityId)
            if (bom == null || row == null) {
                violations += Violation(
                    ViolationCode.REFERENCE_NOT_FOUND,
                    "릴리스할 BOM 개정을 찾을 수 없습니다.",
                    "items",
                    item.entityId,
                )
                return@forEach
            }
            val references = linkedSetOf(row.rootPartRevisionId)
            val rows = lines.findAllByBomRevisionIdOrderBySortNoAscLineKeyAsc(row.id)
            rows.forEach { line ->
                references += line.childPartRevisionId
                line.childBomRevisionId?.let { references += it }
            }
            val coreRevisions = revisions.findAll(references)
            references.forEach { revisionId ->
                if (revisionId in plannedRevisionIds) return@forEach
                if (coreRevisions[revisionId]?.lifecycleState != LifecycleState.RELEASED) {
                    violations += Violation(
                        ViolationCode.COMPONENT_NOT_RELEASED,
                        "BOM이 고정한 하위 개정이 발행되지 않았습니다.",
                        "items",
                        revisionId,
                    )
                }
            }
            if (bom.usage == BomUsage.MBOM) violations += mboms.releaseViolations(bom, row, rows, plannedRevisionIds)
        }
        return violations
    }
}

/** BOM 참조 해석. 고정 개정이 없거나 다른 BOM의 개정이면 null이며 최신본으로 대체하지 않는다. */
@Component
class BomReferenceReader(
    private val boms: PdmBomViewRepository,
    private val bomRevisions: PdmBomRevisionRepository,
    private val parts: PdmPartRepository,
    private val revisions: RevisionService,
) : PdmReferenceReader {
    override val entityType: String = PdmRefs.BOM

    override fun find(entityId: String, revisionId: String?): PdmReference? {
        val bom = boms.findById(entityId).orElse(null) ?: return null
        val owner = PdmRefs.ref(PdmRefs.BOM, bom.id)
        val selected = if (revisionId == null) {
            revisions.findLatest(owner) ?: return null
        } else {
            bomRevisions.findByIdAndBomId(revisionId, bom.id) ?: return null
            revisions.find(revisionId) ?: return null
        }
        bomRevisions.findByIdAndBomId(selected.id, bom.id) ?: return null
        val rootPart = parts.findById(bom.rootPartId).orElse(null)
        return PdmReference(
            scopeId = bom.scopeId,
            displayName = "${rootPart?.number ?: bom.rootPartId} ${if (bom.usage == BomUsage.MBOM) "MBOM" else "BOM"} ${selected.displayLabel}",
            revisionId = selected.id,
        )
    }

    override fun findScopeIds(entityIds: Set<String>): Map<String, String> = boms.findAllById(entityIds).associate { it.id to it.scopeId }
}

/** A의 남은 초안(품목·BOM 최신 IN_WORK 개정)이 있는 멤버의 해제·편집 권한 없는 역할 변경을 막는다. */
@Component
class PdmPartBomMembershipGuard(
    private val parts: PdmPartRepository,
    private val boms: PdmBomViewRepository,
    private val revisions: RevisionService,
) : PdmMembershipGuard {
    override fun blockers(scopeId: String, userId: String): List<Violation> {
        val ownedParts = parts.findAllByScopeIdAndOwnerId(scopeId, userId).map { it.id }
        val ownedBoms = boms.findAllByScopeIdAndOwnerId(scopeId, userId).map { it.id }
        val drafts = revisions.findLatest(ModuleCodes.PDM, PdmRefs.PART, ownedParts).values +
            revisions.findLatest(ModuleCodes.PDM, PdmRefs.BOM, ownedBoms).values
        return if (drafts.any { it.lifecycleState == LifecycleState.IN_WORK }) {
            listOf(Violation(ViolationCode.MEMBER_HAS_DRAFTS, "남은 초안이 있습니다.", "userId", userId))
        } else {
            emptyList()
        }
    }
}

/** 데모 품목·EBOM. 이미 있는 범위·품목·BOM은 덮어쓰지 않고 없는 것만 업무 서비스로 만든다. */
@Component
@Order(20)
class PdmPartBomDemoContributor(
    private val scopeRepository: PdmScopeRepository,
    private val users: UserService,
    private val access: PdmAccess,
    private val parts: PdmPartRepository,
    private val boms: PdmBomViewRepository,
    private val partService: PartService,
    private val bomService: BomService,
) : PdmDemoContributor {
    private data class DemoPart(val number: String, val name: String, val description: String, val unit: String)

    override fun seed() {
        val scope = scopeRepository.findByCode(PdmDemoFixtures.SCOPE_MAIN) ?: return
        val actor = users.findActiveActor(OWNER_LOGIN) ?: return
        val readable = access.findReadable(setOf(scope.id), actor)[scope.id] ?: return
        if (readable.role?.canEdit != true) return
        var version = readable.version

        val existing = parts.findAllByScopeIdOrderByNumber(scope.id).associateBy { it.number }
        DEMO_PARTS.filter { it.number !in existing }.forEach { demo ->
            version = partService.create(
                scope.id,
                actor,
                version,
                PartCreate(demo.number, demo.name, demo.description, demo.unit),
            ).scopeVersion
        }
        val byNumber = partService.list(scope.id, null, actor).items.associateBy { it.number }
        val root = byNumber[ROOT_NUMBER] ?: return
        val housing = byNumber[HOUSING_NUMBER] ?: return
        val gear = byNumber[GEAR_NUMBER] ?: return
        val bolt = byNumber[BOLT_NUMBER] ?: return

        val existingBoms = boms.findAllByScopeId(scope.id).associateBy { it.rootPartId to it.usage }
        val housingBom = existingBoms[housing.id to BomUsage.EBOM]?.let {
            bomService.get(scope.id, it.id, null, actor).item
        } ?: run {
            val created = bomService.create(scope.id, actor, version, BomCreate(housing.id, housing.revision.revisionId))
            version = created.scopeVersion
            val written = bomService.put(
                scope.id,
                created.result.id,
                actor,
                version,
                BomPut(
                    housing.revision.revisionId,
                    listOf(
                        BomLineInput(
                            sortNo = 1,
                            childPartId = gear.id,
                            childPartRevisionId = gear.revision.revisionId,
                            quantity = "2",
                            unit = gear.unit,
                            note = "감속 기어",
                        ),
                        BomLineInput(
                            sortNo = 2,
                            childPartId = bolt.id,
                            childPartRevisionId = bolt.revision.revisionId,
                            quantity = "4",
                            unit = bolt.unit,
                            note = "하우징 고정",
                        ),
                    ),
                ),
            )
            version = written.scopeVersion
            written.result
        }

        if (existingBoms[root.id to BomUsage.EBOM] != null) return
        val created = bomService.create(scope.id, actor, version, BomCreate(root.id, root.revision.revisionId))
        version = created.scopeVersion
        bomService.put(
            scope.id,
            created.result.id,
            actor,
            version,
            BomPut(
                root.revision.revisionId,
                listOf(
                    BomLineInput(
                        sortNo = 1,
                        childPartId = housing.id,
                        childPartRevisionId = housingBom.rootPartRevisionId,
                        childBomRevisionId = housingBom.revision.revisionId,
                        quantity = "1",
                        unit = housing.unit,
                        note = "모터 하우징 조립품",
                    ),
                    BomLineInput(
                        sortNo = 2,
                        childPartId = bolt.id,
                        childPartRevisionId = bolt.revision.revisionId,
                        quantity = "2",
                        unit = bolt.unit,
                        note = "모듈 고정",
                    ),
                ),
            ),
        )
    }

    private companion object {
        const val OWNER_LOGIN = "engineer"
        const val ROOT_NUMBER = "ACT-100"
        const val HOUSING_NUMBER = "ACT-110"
        const val GEAR_NUMBER = "ACT-120"
        const val BOLT_NUMBER = "ACT-130"
        val DEMO_PARTS = listOf(
            DemoPart(ROOT_NUMBER, "구동 모듈", "전동 구동 모듈 어셈블리", "EA"),
            DemoPart(HOUSING_NUMBER, "모터 하우징", "구동 모듈 하우징", "EA"),
            DemoPart(GEAR_NUMBER, "구동 기어", "감속 기어 세트", "EA"),
            DemoPart(BOLT_NUMBER, "고정 볼트", "M4 고정 볼트", "EA"),
        )
    }
}

/** BOM 소유자 변경. 루트 품목의 소유자는 바꾸지 않는다. */
@Component
class PdmBomOwnedTarget(private val boms: PdmBomViewRepository) : PdmOwnedTarget {
    override val entityType = PdmRefs.BOM

    override fun findOwner(scopeId: String, entityId: String): String? = boms.findByIdAndScopeId(entityId, scopeId)?.ownerId

    override fun changeOwner(scopeId: String, entityId: String, ownerId: String) {
        val target = boms.findForUpdate(entityId, scopeId) ?: throw PlmException.notFound("BOM을 찾을 수 없습니다.")
        target.ownerId = ownerId
    }
}
