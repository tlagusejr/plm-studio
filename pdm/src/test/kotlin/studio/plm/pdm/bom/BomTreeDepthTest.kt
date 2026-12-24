package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.invocation.InvocationOnMock
import studio.plm.core.audit.AuditLogService
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.user.Actor
import studio.plm.core.user.SystemRole
import studio.plm.pdm.api.BomTree
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmOwnerChangeRule
import studio.plm.pdm.api.PdmReadScope
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.part.PdmPart
import studio.plm.pdm.part.PdmPartRepository
import studio.plm.pdm.part.PdmPartRevision
import studio.plm.pdm.part.PdmPartRevisionRepository
import java.math.BigDecimal
import java.time.Instant
import java.util.Optional
import java.util.UUID

/** 트리 전개의 스택 안전성과 순서. DB 없이 라인 그래프만 대역으로 준다. */
class BomTreeDepthTest {
    private val scopeId = UUID.randomUUID().toString()
    private val actor = Actor("u1", "viewer", "조회자", SystemRole.USER)
    private val part = PdmPart(scopeId, "P-1", "u1")
    private val partRevision = PdmPartRevision(UUID.randomUUID().toString(), part.id, "품목", null, "EA")
    private val bom = PdmBomView(scopeId, part.id, BomUsage.EBOM, "u1")

    /** BOM 개정 ID → (lineKey, 수량, 하위 BOM 개정 ID). 첫 키가 루트다. */
    private fun tree(graph: Map<String, List<Triple<String, String, String?>>>): BomTree {
        val rootId = graph.keys.first()
        val core = RevisionView(
            partRevision.id, PdmRefs.ref(PdmRefs.PART, part.id), "A", 1, 1,
            LifecycleState.IN_WORK, "u1", Instant.EPOCH, null, null,
        )
        val access = stub<PdmAccess> { PdmReadScope(scopeId, "S", "범위", "u1", PdmRole.VIEWER, 7, PdmOwnerChangeRule.MANAGER_AND_OWNER) }
        val boms = stub<PdmBomViewRepository> { bom }
        val bomRevisions = stub<PdmBomRevisionRepository> { call ->
            if (call.method.name == "findAllById") {
                ids(call).map { PdmBomRevision(it, bom.id, part.id, partRevision.id) }
            } else {
                PdmBomRevision(rootId, bom.id, part.id, partRevision.id)
            }
        }
        val lines = stub<PdmBomLineRepository> { call ->
            graph.getValue(call.getArgument(0)).mapIndexed { index, (key, quantity, child) ->
                PdmBomLine(call.getArgument(0), key, index, part.id, partRevision.id, child, BigDecimal(quantity), "EA", null)
            }
        }
        val parts = stub<PdmPartRepository> { listOf(part) }
        val partRevisions = stub<PdmPartRevisionRepository> { call ->
            if (call.method.name == "findById") Optional.of(partRevision) else listOf(partRevision)
        }
        val revisions = stub<RevisionService> { call ->
            if (call.method.name == "findAll") mapOf(partRevision.id to core) else core
        }
        val service = BomService(
            access, boms, bomRevisions, lines, parts, partRevisions, revisions, mock(AuditLogService::class.java),
            PdmBomProperties("5000"),
        )
        return service.tree(scopeId, bom.id, rootId, actor).item
    }

    private inline fun <reified T : Any> stub(crossinline answer: (InvocationOnMock) -> Any?): T =
        mock(T::class.java) { call -> answer(call) }

    @Suppress("UNCHECKED_CAST")
    private fun ids(call: InvocationOnMock): List<String> = (call.getArgument<Any>(0) as Iterable<String>).toList()

    @Test
    fun `BOM-17 라인 5000단 체인을 작은 스택에서도 순서와 누계 그대로 전개한다`() {
        val ids = List(5000) { UUID.randomUUID().toString() }
        val graph = ids.indices.associate { ids[it] to listOf(Triple("k$it", "1", ids.getOrNull(it + 1))) }
        var result: Result<BomTree>? = null
        // 호출 깊이가 BOM 깊이에 비례하면 256KB 스택에서 넘친다.
        Thread(null, { result = runCatching { tree(graph) } }, "small-stack", 256L * 1024).apply {
            start()
            join()
        }

        val nodes = result!!.getOrThrow().nodes

        assertThat(nodes).hasSize(5000)
        assertThat(nodes.map { it.depth }).isEqualTo((1..5000).toList())
        assertThat(nodes.last().path).isEqualTo(List(5000) { "k$it" })
        assertThat(nodes.last().totalQuantity).isEqualTo("1")
    }

    @Test
    fun `BOM-19 깊이 설정이 5000이어도 노드 5000개 상한은 그대로다`() {
        val (root, sub) = List(2) { UUID.randomUUID().toString() }
        val graph = mapOf(
            root to List(5) { Triple("r$it", "1", sub) },
            sub to List(1000) { Triple("s$it", "1", null) },
        )

        assertThatThrownBy { tree(graph) }.hasMessageContaining("BOM 트리 노드는 5000개를 넘을 수 없습니다.")
    }

    @Test
    fun `BOM-17 형제 순서·공유 하위 재전개·경로 안 순환 차단이 그대로다`() {
        val (root, shared, leaf) = List(3) { UUID.randomUUID().toString() }
        val nodes = tree(
            mapOf(
                root to listOf(Triple("a", "2", shared), Triple("b", "3", shared), Triple("self", "1", root)),
                shared to listOf(Triple("back", "5", root), Triple("down", "7", leaf), Triple("same", "1", shared)),
                leaf to listOf(Triple("end", "11", null)),
            ),
        ).nodes

        assertThat(nodes.map { Triple(it.path.joinToString("/"), it.depth, it.totalQuantity) }).containsExactly(
            Triple("a", 1, "2"),
            Triple("a/back", 2, "10"),
            Triple("a/down", 2, "14"),
            Triple("a/down/end", 3, "154"),
            Triple("a/same", 2, "2"),
            Triple("b", 1, "3"),
            Triple("b/back", 2, "15"),
            Triple("b/down", 2, "21"),
            Triple("b/down/end", 3, "231"),
            Triple("b/same", 2, "3"),
            Triple("self", 1, "1"),
        )
    }
}
