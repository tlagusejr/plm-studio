package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Import
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.pdm.PdmJpaTest
import studio.plm.pdm.PdmTestData
import studio.plm.pdm.TestScope
import studio.plm.pdm.api.BomCreate
import studio.plm.pdm.api.BomDetail
import studio.plm.pdm.api.BomLineInput
import studio.plm.pdm.api.BomPut
import studio.plm.pdm.api.BomRevisionCreate
import studio.plm.pdm.api.PartCreate
import studio.plm.pdm.api.PartView
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRevisionCreate
import studio.plm.pdm.api.ReleaseItem
import studio.plm.pdm.part.PartReleaseTarget
import studio.plm.pdm.part.PartService
import studio.plm.pdm.shared.PdmReleaseCoordinator
import java.util.UUID

/** BOM 서비스·릴리스 대상·멤버십 가드를 실제 H2에서 확인한다. 상대 도메인 없이 돈다. */
@PdmJpaTest
@Import(
    PartService::class,
    BomService::class,
    PartReleaseTarget::class,
    BomReleaseTarget::class,
    BomReferenceReader::class,
    PdmPartBomMembershipGuard::class,
)
class BomServiceTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val parts: PartService,
    @Autowired private val boms: BomService,
    @Autowired private val partTarget: PartReleaseTarget,
    @Autowired private val bomTarget: BomReleaseTarget,
    @Autowired private val reader: BomReferenceReader,
    @Autowired private val coordinator: PdmReleaseCoordinator,
    @Autowired private val guard: PdmPartBomMembershipGuard,
    @Autowired private val audit: AuditLogService,
) {
    private lateinit var scope: TestScope

    @BeforeEach
    fun setUp() {
        scope = data.scope()
    }

    @Test
    fun `BOM-01 직접·간접 순환을 품목 기준으로 막는다`() {
        val a = createPart("A-100")
        val b = createPart("A-110")
        val c = createPart("A-120")
        val bomA = createBom(a, listOf(line(b)))
        val bomB = createBom(b, listOf(line(c)))
        val bomC = createBom(c, emptyList())
        val before = scope.version

        assertViolation(ErrorCode.BOM_CYCLE, ViolationCode.COMPONENT_CYCLE) {
            boms.put(scope.id, bomC.id, scope.editor, before, BomPut(c.revision.revisionId, listOf(line(a))))
        }
        assertThat(scope.version).isEqualTo(before)
        assertThat(boms.get(scope.id, bomC.id, null, scope.viewer).item.lines).isEmpty()

        assertViolation(ErrorCode.BOM_CYCLE, ViolationCode.COMPONENT_CYCLE) {
            boms.put(scope.id, bomA.id, scope.editor, before, BomPut(a.revision.revisionId, listOf(line(b), line(a))))
        }
        assertThat(scope.version).isEqualTo(before)
        assertThat(bomB.id).isNotEqualTo(bomA.id)
    }

    @Test
    fun `대체된 미발행 반복에만 남은 연결은 새 구조를 막지 않는다`() {
        val x = createPart("C-100")
        val y = createPart("C-110")
        val bomX = createBom(x, listOf(line(y)))
        val bomY = createBom(y, emptyList())
        assertViolation(ErrorCode.BOM_CYCLE, ViolationCode.COMPONENT_CYCLE) { putLines(bomY, y, listOf(line(x))) }

        nextBomRevision(bomX, x, RevisionChange.NEW_ITERATION)
        putLines(bomX, x, emptyList())

        assertThat(putLines(bomY, y, listOf(line(x))).lines.single().childPartId).isEqualTo(x.id)
        assertViolation(ErrorCode.BOM_CYCLE, ViolationCode.COMPONENT_CYCLE) { putLines(bomX, x, listOf(line(y))) }
    }

    @Test
    fun `대체된 반복이라도 하위 BOM으로 고정하면 순환으로 막는다`() {
        val x = createPart("C-200")
        val y = createPart("C-210")
        val z = createPart("C-220")
        val oldX = createBom(x, listOf(line(y)))
        val bomY = createBom(y, emptyList())
        nextBomRevision(oldX, x, RevisionChange.NEW_ITERATION)
        putLines(oldX, x, emptyList())
        val pinned = line(x, childBomRevisionId = oldX.revision.revisionId)

        assertViolation(ErrorCode.BOM_CYCLE, ViolationCode.COMPONENT_CYCLE) { putLines(bomY, y, listOf(pinned)) }

        // 다른 BOM이 고정한 경우에도 그 BOM을 거쳐 이어지는 순환을 찾는다.
        createBom(z, listOf(pinned))
        assertViolation(ErrorCode.BOM_CYCLE, ViolationCode.COMPONENT_CYCLE) { putLines(bomY, y, listOf(line(z))) }
    }

    @Test
    fun `발행된 개정의 연결은 다음 개정에서 빠져도 순환 검사에 남는다`() {
        val x = createPart("C-300")
        val y = createPart("C-310")
        val bomX = createBom(x, listOf(line(y)))
        val bomY = createBom(y, emptyList())
        data.release(scope, bomX.revision.revisionId)
        nextBomRevision(bomX, x, RevisionChange.NEW_REVISION)
        putLines(bomX, x, emptyList())

        assertViolation(ErrorCode.BOM_CYCLE, ViolationCode.COMPONENT_CYCLE) { putLines(bomY, y, listOf(line(x))) }
    }

    @Test
    fun `BOM 저장 감사는 바뀐 라인의 전후 값을 남긴다`() {
        val root = createPart("U-100")
        val kept = createPart("U-110")
        val changed = createPart("U-120")
        val removed = createPart("U-130")
        val added = createPart("U-140")
        val bom = createBom(root, listOf(line(kept, sortNo = 1), line(changed, "2", sortNo = 2), line(removed, "3", sortNo = 3)))
        val keys = bom.lines.associate { it.childPartNumber to it.lineKey }

        putLines(
            bom, root,
            listOf(
                line(kept, lineKey = keys.getValue("U-110"), sortNo = 1),
                line(changed, "20", lineKey = keys.getValue("U-120"), sortNo = 2),
                line(added, "4", sortNo = 4),
            ),
        )

        val record = audit.list(PdmRefs.scope(scope.id)).single { it.action == "BOM_UPDATED" && it.beforeState!!.startsWith("lines=3") }
        assertThat(record.beforeState).isEqualTo(
            "lines=3; U-120#2(quantity=2); U-130#3(part=U-130,revision=A.1,quantity=3,unit=EA,sortNo=3)",
        )
        assertThat(record.afterState).isEqualTo(
            "lines=3; U-120#2(quantity=20); U-140#4(part=U-140,revision=A.1,quantity=4,unit=EA,sortNo=4)",
        )
    }

    @Test
    fun `BOM 저장 감사가 길면 남은 라인 수를 적고 열 길이를 넘지 않는다`() {
        val root = createPart("U-200")
        val child = createPart("U-210")
        createBom(root, (1..100).map { line(child, sortNo = it) })

        val record = audit.list(PdmRefs.scope(scope.id)).single { it.action == "BOM_UPDATED" }
        val written = Regex("U-210#").findAll(record.afterState!!).count()
        assertThat(record.afterState).startsWith("lines=100; ").endsWith(" 외 ${100 - written}건").hasSizeLessThanOrEqualTo(1000)
        assertThat(record.beforeState).isEqualTo("lines=0 외 ${100 - written}건")
        assertThat(written).isPositive()
    }

    @Test
    fun `BOM-02 공유 하위 조립품이 경로마다 따로 나오고 누계 수량이 정확하다`() {
        val root = createPart("A-200")
        val shared = createPart("A-210")
        val leaf = createPart("A-220")
        val other = createPart("A-230")
        val bomShared = createBom(shared, listOf(line(leaf, "2")))
        val sharedRevision = bomShared.revision.revisionId
        val bomRoot = createBom(
            root,
            listOf(line(shared, "3", sharedRevision, sortNo = 1), line(shared, "5", sharedRevision, sortNo = 2)),
        )
        createBom(other, listOf(line(shared, "7", sharedRevision)))

        val tree = boms.tree(scope.id, bomRoot.id, null, scope.editor).item
        assertThat(tree.nodes).hasSize(4)
        val firstRootKey = tree.nodes[0].line.lineKey
        val secondRootKey = tree.nodes[2].line.lineKey
        val leafKey = tree.nodes[1].line.lineKey
        assertThat(tree.nodes.map { it.path to it.totalQuantity }).containsExactly(
            listOf(firstRootKey) to "3",
            listOf(firstRootKey, leafKey) to "6",
            listOf(secondRootKey) to "5",
            listOf(secondRootKey, leafKey) to "10",
        )
        assertThat(tree.nodes.map { it.depth }).containsExactly(1, 2, 1, 2)

        val used = boms.whereUsed(scope.id, leaf.id, null, scope.viewer).items
        assertThat(used).hasSize(3)
        assertThat(used).allSatisfy { path ->
            assertThat(path.steps).hasSize(2)
            assertThat(path.steps[0].bomId).isEqualTo(bomShared.id)
            assertThat(path.steps[0].quantity).isEqualTo("2")
        }
        assertThat(used.map { it.steps[1].quantity }).containsExactlyInAnyOrder("3", "5", "7")
        assertThat(used.map { it.steps[1].rootPartNumber }).containsExactlyInAnyOrder("A-200", "A-200", "A-230")
        val direct = boms.whereUsed(scope.id, shared.id, null, scope.viewer).items
        assertThat(direct).hasSize(3)
        assertThat(direct).allSatisfy { assertThat(it.steps).hasSize(1) }
    }

    @Test
    fun `BOM-03 하위 BOM의 루트 개정과 자품목 개정 불일치를 거부한다`() {
        val shared = createPart("A-300")
        val other = createPart("A-310")
        val bomShared = createBom(shared, emptyList())
        val before = scope.version
        assertViolation(ErrorCode.INVALID_INPUT, ViolationCode.COMPONENT_MISMATCH) {
            boms.put(
                scope.id,
                bomShared.id,
                scope.editor,
                before,
                BomPut(shared.revision.revisionId, listOf(line(other, childBomRevisionId = bomShared.revision.revisionId))),
            )
        }
        assertViolation(ErrorCode.INVALID_INPUT, ViolationCode.COMPONENT_MISMATCH) {
            boms.put(
                scope.id,
                bomShared.id,
                scope.editor,
                before,
                BomPut(shared.revision.revisionId, listOf(line(other).copy(childPartRevisionId = shared.revision.revisionId))),
            )
        }
        assertThat(scope.version).isEqualTo(before)
        assertThat(boms.get(scope.id, bomShared.id, null, scope.viewer).item.lines).isEmpty()
    }

    @Test
    fun `BOM-06 발행 BOM은 하위 품목이 새로 개정돼도 불변이다`() {
        val root = createPart("A-400")
        val child = createPart("A-410")
        val bom = createBom(root, listOf(line(child, "2")))
        val childRevision = child.revision.revisionId
        data.release(scope, root.revision.revisionId)
        data.release(scope, childRevision)
        data.release(scope, bom.revision.revisionId)

        val newer = parts.createRevision(
            scope.id,
            child.id,
            scope.editor,
            scope.version,
            PdmRevisionCreate(RevisionChange.NEW_REVISION, "새 하위 개정"),
        )
        scope.version = newer.scopeVersion
        val detail = boms.get(scope.id, bom.id, null, scope.editor).item
        assertThat(detail.revision.state).isEqualTo(LifecycleState.RELEASED)
        assertThat(detail.lines.single().childPartRevisionId).isEqualTo(childRevision)
        assertThat(detail.lines.single().childPartRevisionLabel).isEqualTo("A")
        assertThat(detail.lines.single().childPartIteration).isEqualTo(1)
        assertThat(boms.tree(scope.id, bom.id, null, scope.editor).item.nodes.single().line.childPartRevisionId)
            .isEqualTo(childRevision)
        assertCode(ErrorCode.INVALID_TRANSITION) {
            boms.put(scope.id, bom.id, scope.editor, scope.version, BomPut(root.revision.revisionId, emptyList()))
        }
    }

    @Test
    fun `BOM-07 릴리스 검증이 미발행 하위 참조를 막고 같은 ECO의 하위는 허용한다`() {
        val root = createPart("A-500")
        val child = createPart("A-510")
        val bom = createBom(root, listOf(line(child)))
        val bomItem = ReleaseItem(PdmRefs.BOM, bom.id, null, bom.revision.revisionId)
        val rootItem = ReleaseItem(PdmRefs.PART, root.id, null, root.revision.revisionId)
        val childItem = ReleaseItem(PdmRefs.PART, child.id, null, child.revision.revisionId)
        val planned = setOf(bom.revision.revisionId, root.revision.revisionId, child.revision.revisionId)

        assertThat(bomTarget.validate(scope.id, listOf(bomItem), emptySet()).map { it.code })
            .contains(ViolationCode.COMPONENT_NOT_RELEASED)
        assertThat(bomTarget.validate(scope.id, listOf(bomItem), planned)).isEmpty()
        assertViolation(ErrorCode.RELEASE_BLOCKED, ViolationCode.COMPONENT_NOT_RELEASED) {
            data.inTx { coordinator.requireValid(scope.id, listOf(bomItem), LifecycleState.IN_WORK) }
        }
        data.inTx { coordinator.requireValid(scope.id, listOf(bomItem, rootItem, childItem), LifecycleState.IN_WORK) }
    }

    @Test
    fun `BOM-09 사용 중인 BOM의 루트 개정 변경을 거부한다`() {
        val shared = createPart("A-600")
        val parent = createPart("A-610")
        val bomShared = createBom(shared, emptyList())
        createBom(parent, listOf(line(shared, childBomRevisionId = bomShared.revision.revisionId)))
        val next = parts.createRevision(
            scope.id,
            shared.id,
            scope.editor,
            scope.version,
            PdmRevisionCreate(RevisionChange.NEW_ITERATION),
        )
        scope.version = next.scopeVersion
        val before = scope.version
        assertCode(ErrorCode.REFERENCE_IN_USE) {
            boms.put(scope.id, bomShared.id, scope.editor, before, BomPut(next.result.revision.revisionId, emptyList()))
        }
        assertThat(scope.version).isEqualTo(before)
        assertThat(boms.get(scope.id, bomShared.id, null, scope.viewer).item.rootPartRevisionId)
            .isEqualTo(shared.revision.revisionId)
    }

    @Test
    fun `BOM 개정은 상태 조건을 지키고 라인 계보 키를 복사한다`() {
        val root = createPart("A-700")
        val child = createPart("A-710")
        val bom = createBom(root, listOf(line(child, "3")))
        val lineKey = bom.lines.single().lineKey
        assertCode(ErrorCode.INVALID_TRANSITION) {
            boms.createRevision(
                scope.id,
                bom.id,
                scope.editor,
                scope.version,
                BomRevisionCreate(RevisionChange.NEW_REVISION, root.revision.revisionId),
            )
        }
        val iteration = boms.createRevision(
            scope.id,
            bom.id,
            scope.editor,
            scope.version,
            BomRevisionCreate(RevisionChange.NEW_ITERATION, root.revision.revisionId, "반복"),
        )
        scope.version = iteration.scopeVersion
        assertThat(iteration.result.revision.revisionLabel).isEqualTo("A")
        assertThat(iteration.result.revision.iteration).isEqualTo(2)
        assertThat(iteration.result.lines.single().lineKey).isEqualTo(lineKey)
        assertThat(iteration.result.lines.single().quantity).isEqualTo("3")

        data.release(scope, iteration.result.revision.revisionId)
        assertCode(ErrorCode.INVALID_TRANSITION) {
            boms.createRevision(
                scope.id,
                bom.id,
                scope.editor,
                scope.version,
                BomRevisionCreate(RevisionChange.NEW_ITERATION, root.revision.revisionId),
            )
        }
        val revision = boms.createRevision(
            scope.id,
            bom.id,
            scope.editor,
            scope.version,
            BomRevisionCreate(RevisionChange.NEW_REVISION, root.revision.revisionId, "정식 개정"),
        )
        scope.version = revision.scopeVersion
        assertThat(revision.result.revision.revisionLabel).isEqualTo("B")
        assertThat(revision.result.revision.iteration).isEqualTo(1)
        assertThat(revision.result.lines.single().lineKey).isEqualTo(lineKey)
    }

    @Test
    fun `참조 해석은 고정 BOM 개정만 따르고 다른 BOM 개정은 거부한다`() {
        val root = createPart("A-800")
        val bom = createBom(root, emptyList())
        assertThat(reader.find(bom.id, null)?.revisionId).isEqualTo(bom.revision.revisionId)
        assertThat(reader.find(bom.id, bom.revision.revisionId)?.scopeId).isEqualTo(scope.id)
        assertThat(reader.find(bom.id, UUID.randomUUID().toString())).isNull()
        val other = createPart("A-810")
        val otherBom = createBom(other, emptyList())
        assertThat(reader.find(bom.id, otherBom.revision.revisionId)).isNull()
        assertThat(bomTarget.describe(scope.id, setOf(bom.revision.revisionId)).getValue(bom.revision.revisionId).number).isEqualTo("A-800")
        data.inTx { bomTarget.lockAll(scope.id, listOf(bom.id)) }
    }

    @Test
    fun `남은 품목·BOM 초안이 있는 소유자는 멤버 해제를 막는다`() {
        val part = createPart("A-900")
        assertThat(guard.blockers(scope.id, scope.editor.userId).map { it.code }).contains(ViolationCode.MEMBER_HAS_DRAFTS)
        data.release(scope, part.revision.revisionId)
        assertThat(guard.blockers(scope.id, scope.editor.userId)).isEmpty()
        createBom(part, emptyList())
        assertThat(guard.blockers(scope.id, scope.editor.userId).map { it.code }).contains(ViolationCode.MEMBER_HAS_DRAFTS)
        assertThat(partTarget.describe(scope.id, setOf(part.revision.revisionId))).hasSize(1)
    }

    @Test
    fun `A-2 tree 상한 이내의 공유 하위 조립품 경로는 모두 보존된다`() {
        val (leaf, top) = buildSharedChain("OK", 11)
        val tree = boms.tree(scope.id, top.id, null, scope.viewer).item
        assertThat(tree.nodes).hasSize(4094)
        val paths = boms.whereUsed(scope.id, leaf.id, null, scope.viewer).items
        assertThat(paths).hasSize(2048)
        assertThat(paths.map { it.steps.size }.distinct()).containsExactly(11)
        assertThat(paths.first().steps.first().bomId).isNotEqualTo(top.id)
        assertThat(paths.first().steps.last().bomId).isEqualTo(top.id)
        assertThat(paths.first().steps.last().rootPartId).isEqualTo(top.rootPartId)
    }

    @Test
    fun `A-2 tree 상한을 넘는 Where-Used는 재귀 확장 중 결정론적으로 거절된다`() {
        val (leaf, top) = buildSharedChain("NO", 12)
        assertThatThrownBy { boms.tree(scope.id, top.id, null, scope.viewer) }
            .isInstanceOfSatisfying(PlmException::class.java) {
                assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT)
                assertThat(it.violations.map { v -> v.code }).contains(ViolationCode.OUT_OF_RANGE)
                assertThat(it.violations.first().field).isEqualTo("tree")
            }
        val first = failure { boms.whereUsed(scope.id, leaf.id, null, scope.viewer) }
        assertThat(first).describedAs("상한을 넘는 Where-Used는 응답을 만들지 않고 거절해야 한다").isNotNull
        assertThat(first!!.code).isEqualTo(ErrorCode.INVALID_INPUT)
        assertThat(first.violations.first().code).isEqualTo(ViolationCode.OUT_OF_RANGE)
        assertThat(first.violations.first().field).isEqualTo("where-used")
        val second = failure { boms.whereUsed(scope.id, leaf.id, null, scope.viewer) }
        assertThat(second).isNotNull
        assertThat(second!!.code).isEqualTo(first.code)
        assertThat(second.violations).isEqualTo(first.violations)
        assertThat(second.message).isEqualTo(first.message)
    }

    @Test
    fun `A-2 Where-Used는 방문 단계 5000개까지 모두 돌려주고 5001개째에 거절한다`() {
        val leaf = createPart("A2-EDGE-0")
        val shared = createPart("A2-EDGE-1")
        val top = createPart("A2-EDGE-2")
        val sharedBom = createBom(shared, (1..50).map { line(leaf, sortNo = it) })
        createBom(top, (1..99).map { line(shared, childBomRevisionId = sharedBom.revision.revisionId, sortNo = it) })

        // 하위 단계 50개 + 경로별 상위 단계 50 * 99개 = 5000개. 하위 단계는 상위 경로가 공유해도 한 번만 센다.
        val paths = boms.whereUsed(scope.id, leaf.id, null, scope.viewer).items
        assertThat(paths).hasSize(4950)
        assertThat(paths.map { path -> path.steps.map { it.lineKey } }.distinct()).hasSize(4950)

        createBom(createPart("A2-EDGE-3"), listOf(line(leaf)))
        val rejected = failure { boms.whereUsed(scope.id, leaf.id, null, scope.viewer) }
        assertThat(rejected).describedAs("5001개째 단계에서 거절해야 한다").isNotNull
        assertThat(rejected!!.code).isEqualTo(ErrorCode.INVALID_INPUT)
        assertThat(rejected.violations.map { it.code to it.field }).containsExactly(ViolationCode.OUT_OF_RANGE to "where-used")
    }

    private fun buildSharedChain(prefix: String, levels: Int): Pair<PartView, BomDetail> {
        val leaf = createPart("A2-$prefix-0")
        var child = leaf
        var childBomRevisionId: String? = null
        var top: BomDetail? = null
        for (level in 1..levels) {
            val parent = createPart("A2-$prefix-$level")
            val lines = listOf(
                line(child, "1", childBomRevisionId = childBomRevisionId, sortNo = 1),
                line(child, "1", childBomRevisionId = childBomRevisionId, sortNo = 2),
            )
            top = createBom(parent, lines)
            child = parent
            childBomRevisionId = top.revision.revisionId
        }
        return leaf to checkNotNull(top)
    }

    private fun failure(block: () -> Unit): PlmException? =
        try {
            block()
            null
        } catch (error: PlmException) {
            error
        }

    private fun line(
        part: PartView,
        quantity: String = "1",
        childBomRevisionId: String? = null,
        lineKey: String? = null,
        sortNo: Int = 1,
    ) = BomLineInput(
        lineKey = lineKey,
        sortNo = sortNo,
        childPartId = part.id,
        childPartRevisionId = part.revision.revisionId,
        childBomRevisionId = childBomRevisionId,
        quantity = quantity,
        unit = part.unit,
    )

    private fun createPart(number: String): PartView {
        val response = parts.create(scope.id, scope.editor, scope.version, PartCreate(number, "품목 $number", null, "EA"))
        scope.version = response.scopeVersion
        return response.result
    }

    private fun createBom(root: PartView, lines: List<BomLineInput>): BomDetail {
        val created = boms.create(scope.id, scope.editor, scope.version, BomCreate(root.id, root.revision.revisionId))
        scope.version = created.scopeVersion
        if (lines.isEmpty()) return created.result
        val saved = boms.put(scope.id, created.result.id, scope.editor, scope.version, BomPut(root.revision.revisionId, lines))
        scope.version = saved.scopeVersion
        return saved.result
    }

    private fun putLines(bom: BomDetail, root: PartView, lines: List<BomLineInput>): BomDetail {
        val saved = boms.put(scope.id, bom.id, scope.editor, scope.version, BomPut(root.revision.revisionId, lines))
        scope.version = saved.scopeVersion
        return saved.result
    }

    private fun nextBomRevision(bom: BomDetail, root: PartView, change: RevisionChange): BomDetail {
        val created = boms.createRevision(
            scope.id, bom.id, scope.editor, scope.version, BomRevisionCreate(change, root.revision.revisionId),
        )
        scope.version = created.scopeVersion
        return created.result
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }

    private fun assertViolation(error: ErrorCode, violation: ViolationCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(error)
            assertThat(it.violations.map { v -> v.code }).contains(violation)
        }
    }
}
