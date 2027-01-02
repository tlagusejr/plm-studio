package studio.plm.pms.wbs

import com.fasterxml.jackson.annotation.JsonProperty
import jakarta.persistence.*
import org.springframework.data.domain.Limit
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import studio.plm.core.common.*
import studio.plm.core.common.ViolationCode.*
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.UserWorkRow
import studio.plm.pms.api.ProjectCount
import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode.HALF_UP
import java.time.LocalDate
import java.util.UUID

@Entity
@Table(name = "pms_task")
class Task(
    val projectId: String,
    var parentId: String?,
    var title: String,
    var sortNo: Int,
    var assigneeId: String?,
    var startDate: LocalDate,
    var endDate: LocalDate,
    @Column(precision = 10, scale = 2)
    var weight: BigDecimal,
    /** Hundredths of one percent, null on groups. */
    var progress: Int?,
) : VersionedEntity() {
    val completed: Boolean get() = progress == COMPLETE_PROGRESS

    internal companion object {
        const val COMPLETE_PROGRESS = 10_000
    }
}

@Entity
@Table(name = "pms_task_fs")
class Dependency(val projectId: String, val predecessorId: String, val successorId: String) {
    @Id
    val id = UUID.randomUUID().toString()
    fun view() = DependencyView(id, predecessorId, successorId)
    fun touches(taskId: String) = taskId == predecessorId || taskId == successorId
}

interface TaskRepository : JpaRepository<Task, String> {
    fun findAllByProjectId(projectId: String): List<Task>
    fun findAllByProjectIdIn(ids: Set<String>): List<Task>
    fun existsByProjectIdAndAssigneeId(projectId: String, assigneeId: String): Boolean

    /** 프로젝트별 지연 리프 작업 수. 조건은 BusinessCalendar.isOverdue와 같고, 상위 작업은 progress가 null이라 빠진다. */
    @Query(
        """
        select new studio.plm.pms.api.ProjectCount(t.projectId, count(t.id)) from Task t
        where t.projectId in :projectIds and t.progress <> :complete and t.endDate < :today
        group by t.projectId
        """,
    )
    fun countOverdue(projectIds: Collection<String>, complete: Int, today: LocalDate): List<ProjectCount>

    /** 진행 중인 프로젝트에서 [assigneeId]가 맡은 끝나지 않은 작업. 상위 작업은 progress가 null이라 비교에서 빠진다. */
    @Query(
        """
        select count(t) from Task t, Project p
        where t.projectId = p.id and t.assigneeId = :assigneeId and t.progress < :complete
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE
        """,
    )
    fun countUnfinished(assigneeId: String, complete: Int): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(t.id, p.id, t.title, p.code) from Task t, Project p
        where t.projectId = p.id and t.assigneeId = :assigneeId and t.progress < :complete
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE
        order by p.code, t.title, t.id
        """,
    )
    fun findUnfinished(assigneeId: String, complete: Int, limit: Limit): List<UserWorkRow>
}

interface DependencyRepository : JpaRepository<Dependency, String> {
    fun findAllByProjectId(projectId: String): List<Dependency>
}

data class TaskView(
    val id: String, val parentId: String?, val title: String, val sortNo: Int, val assigneeId: String?,
    val startDate: LocalDate, val endDate: LocalDate, val weight: BigDecimal, val progress: BigDecimal,
    @get:JsonProperty("isLeaf") val isLeaf: Boolean,
)

data class DependencyView(val id: String, val predecessorId: String, val successorId: String, val type: String = "FS")
data class WbsView(val projectVersion: Long, val tasks: List<TaskView>, val dependencies: List<DependencyView>, val progress: BigDecimal)

internal fun conflict(code: ErrorCode, reason: ViolationCode, id: String, message: String): Nothing =
    throw PlmException(code, message, listOf(Violation(reason, message, entityId = id)))

// Exact rational basis points keep nested weighted averages unrounded until serialization.
private class Ratio(val n: BigInteger, val d: BigInteger = BigInteger.ONE) {
    fun display() = n.toBigDecimal(2).divide(d.toBigDecimal(), 2, HALF_UP)

    companion object {
        fun average(children: List<Task>, values: Map<String, Ratio>): Ratio {
            if (children.isEmpty()) return Ratio(BigInteger.ZERO)
            var sum = BigInteger.ZERO
            var denominator = BigInteger.ONE
            var weights = BigInteger.ZERO
            for (task in children) {
                val value = values.getValue(task.id)
                val weight = task.weight.movePointRight(2).toBigIntegerExact()
                sum = sum * value.d + value.n * weight * denominator
                denominator *= value.d
                weights += weight
            }
            denominator *= weights
            val gcd = sum.gcd(denominator)
            return Ratio(sum / gcd, denominator / gcd)
        }
    }
}

class Wbs(rows: Collection<Task>, edges: Collection<Dependency> = emptyList()) {
    val tasks = rows.associateByTo(mutableMapOf()) { it.id }
    val dependencies = edges.toMutableList()

    fun task(id: String) = tasks[id] ?: throw PlmException.notFound()

    /** Preorder reaches every node iff the parent relation is acyclic. Roll up in reverse order. */
    fun view(version: Long, persistGroups: Boolean = false): WbsView {
        val children = tasks.values.sortedWith(compareBy(Task::sortNo, Task::id)).groupBy { it.parentId }
        val roots = children[null].orEmpty()
        val stack = ArrayDeque(roots.asReversed())
        val ordered = mutableListOf<Task>()
        while (stack.isNotEmpty()) {
            val row = stack.removeLast()
            ordered.add(row)
            stack.addAll(children[row.id].orEmpty().asReversed())
        }
        if (ordered.size != tasks.size) {
            val id = (tasks.keys - ordered.map { it.id }.toSet()).first()
            conflict(ErrorCode.WBS_CYCLE, PARENT_CYCLE, id, "작업 트리에 순환이 있습니다.")
        }

        val ratios = mutableMapOf<String, Ratio>()
        val views = mutableMapOf<String, TaskView>()
        for (row in ordered.asReversed()) {
            val group = children[row.id].orEmpty()
            val leaf = group.isEmpty()
            if (!leaf && (row.progress ?: 0) > 0) {
                conflict(ErrorCode.INVALID_TRANSITION, NOT_A_LEAF, row.id, "진행 중인 작업은 그룹으로 바꿀 수 없습니다.")
            }
            val start = group.minOfOrNull { views.getValue(it.id).startDate } ?: row.startDate
            val end = group.maxOfOrNull { views.getValue(it.id).endDate } ?: row.endDate
            val ratio = if (leaf) Ratio((row.progress ?: 0).toBigInteger()) else Ratio.average(group, ratios)
            ratios[row.id] = ratio
            views[row.id] = TaskView(row.id, row.parentId, row.title, row.sortNo, row.assigneeId,
                start, end, row.weight, ratio.display(), leaf)
            if (persistGroups) {
                row.startDate = start
                row.endDate = end
                row.progress = if (leaf) row.progress ?: 0 else null
            }
        }
        return WbsView(version, ordered.map { views.getValue(it.id) }, dependencies.map { it.view() },
            Ratio.average(roots, ratios).display())
    }

    fun validateFs() {
        val incoming = tasks.keys.associateWithTo(mutableMapOf()) { 0 }
        val outgoing = dependencies.groupBy { it.predecessorId }
        for (edge in dependencies) {
            for (id in listOf(edge.predecessorId, edge.successorId)) {
                if (task(id).progress == null) conflict(ErrorCode.FS_CONFLICT, NOT_A_LEAF, id, "리프만 연결할 수 있습니다.")
            }
            incoming[edge.successorId] = incoming.getValue(edge.successorId) + 1
        }
        val queue = ArrayDeque(incoming.filterValues { it == 0 }.keys)
        while (queue.isNotEmpty()) {
            for (edge in outgoing[queue.removeFirst()].orEmpty()) {
                val id = edge.successorId
                incoming[id] = incoming.getValue(id) - 1
                if (incoming[id] == 0) queue.add(id)
            }
        }
        incoming.entries.firstOrNull { it.value > 0 }?.let {
            conflict(ErrorCode.FS_CONFLICT, DEPENDENCY_CYCLE, it.key, "의존선에 순환이 있습니다.")
        }
        for (edge in dependencies) {
            val a = task(edge.predecessorId)
            val b = task(edge.successorId)
            if (a.endDate >= b.startDate) conflict(ErrorCode.FS_CONFLICT, DEPENDENCY_DATE_CONFLICT, b.id,
                "선행 종료일 다음 날부터 시작할 수 있습니다.")
            if (!a.completed && b.progress!! > 0) conflict(ErrorCode.FS_CONFLICT, PREDECESSOR_INCOMPLETE, a.id,
                "선행 작업을 먼저 완료하세요.")
        }
    }
}
