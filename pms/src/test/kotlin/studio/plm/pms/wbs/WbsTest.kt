package studio.plm.pms.wbs

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import java.time.LocalDate

class WbsTest {
    private val start = LocalDate.of(2027, 1, 1)
    private fun task(day: Long = 0, progress: Int = 0, weight: Int = 1, parent: Task? = null) =
        Task("p", parent?.id, "작업", 1, null, start.plusDays(day), start.plusDays(day), weight.toBigDecimal(), progress)
    private fun edge(a: Task, b: Task) = Dependency("p", a.id, b.id)
    private fun fails(code: ViolationCode, body: () -> Unit) {
        assertThat(assertThrows<PlmException> { body() }.violations.single().code).isEqualTo(code)
    }

    @Test fun weighted() {
        assertThat(Wbs(listOf(task(progress = 10000), task(weight = 3))).view(0).progress).isEqualByComparingTo("25.00")
    }

    @Test fun equalWeights() {
        assertThat(Wbs(listOf(task(progress = 9999), task())).view(0).progress).isEqualByComparingTo("50.00")
    }

    @Test fun nestedMove() {
        val left = task()
        val right = task()
        val branch = task(parent = left)
        val leaf = task(2, 10000, parent = branch)
        val tree = Wbs(listOf(left, right, branch, leaf, task(4, parent = right)))
        fun progress() = tree.view(0, true).tasks.associate { it.id to it.progress.toPlainString() }
        assertThat(progress()).containsEntry(left.id, "100.00").containsEntry(right.id, "0.00")
        branch.parentId = right.id
        assertThat(progress()).containsEntry(left.id, "0.00").containsEntry(right.id, "50.00")
        assertThat(left.startDate).isEqualTo(leaf.startDate)
        assertThat(right.startDate).isEqualTo(leaf.startDate)
        assertThat(right.endDate).isEqualTo(start.plusDays(4))
    }

    @Test fun parentCycle() {
        val a = task()
        val b = task(parent = a)
        a.parentId = b.id
        fails(ViolationCode.PARENT_CYCLE) { Wbs(listOf(a, b)).view(0) }
    }

    @Test fun indirectFsCycle() {
        val (a, b, c) = List(3) { task(it.toLong()) }
        fails(ViolationCode.DEPENDENCY_CYCLE) { Wbs(listOf(a,b,c), listOf(edge(a,b), edge(b,c), edge(c,a))).validateFs() }
    }

    @Test fun dateBoundary() {
        val a = task()
        val b = task(1)
        val tree = Wbs(listOf(a,b), listOf(edge(a,b)))
        tree.validateFs()
        a.endDate = b.startDate
        fails(ViolationCode.DEPENDENCY_DATE_CONFLICT) { tree.validateFs() }
    }

    @Test fun lowerPredecessor() {
        val a = task(progress = 10000)
        val b = task(1, 1)
        val tree = Wbs(listOf(a,b), listOf(edge(a,b)))
        tree.validateFs()
        a.progress = 9999
        fails(ViolationCode.PREDECESSOR_INCOMPLETE) { tree.validateFs() }
    }

    @Test fun parentProgressIsNeverStored() {
        val parent = task()
        val tree = Wbs(listOf(parent, task(2, 6543, parent = parent)))
        assertThat(tree.view(0, true).tasks.first().progress).isEqualByComparingTo("65.43")
        assertThat(parent.progress).isNull()
    }
}
