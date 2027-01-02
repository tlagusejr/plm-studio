package studio.plm.pms.wbs

import com.fasterxml.jackson.annotation.JsonIgnore
import com.fasterxml.jackson.annotation.JsonSetter
import com.fasterxml.jackson.annotation.Nulls
import jakarta.persistence.EntityManager
import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.*
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.*
import studio.plm.core.common.ViolationCode.*
import studio.plm.core.notification.NotificationOutbox
import studio.plm.core.user.Actor
import studio.plm.pms.api.*
import studio.plm.pms.project.*
import java.math.BigDecimal
import java.time.LocalDate

data class TaskCreate(
    val title: String, val sortNo: Int?, val startDate: LocalDate, val endDate: LocalDate,
    val parentId: String? = null, val assigneeId: String? = null,
    val weight: BigDecimal = BigDecimal.ONE, val progress: BigDecimal = BigDecimal.ZERO,
)

data class TaskPatch(
    @JsonSetter(nulls = Nulls.FAIL) val title: String? = null,
    @JsonSetter(nulls = Nulls.FAIL) val sortNo: Int? = null,
    @JsonSetter(nulls = Nulls.FAIL) val startDate: LocalDate? = null,
    @JsonSetter(nulls = Nulls.FAIL) val endDate: LocalDate? = null,
    @JsonSetter(nulls = Nulls.FAIL) val weight: BigDecimal? = null,
    @JsonSetter(nulls = Nulls.FAIL) val progress: BigDecimal? = null,
) {
    @get:JsonIgnore var parent: String? = null
        private set
    @get:JsonIgnore var move = false
        private set
    @get:JsonIgnore var assignee: String? = null
        private set
    @get:JsonIgnore var assign = false
        private set

    @JsonSetter("parentId")
    fun moveTo(id: String?) {
        move = true
        parent = id
    }

    @JsonSetter("assigneeId")
    fun assignTo(id: String?) {
        assign = true
        assignee = id
    }

    fun structural() = move || assign || listOf(title, sortNo, startDate, endDate, weight).any { it != null }
}

data class DependencyCreate(val predecessorId: String, val successorId: String)

@Service
@Transactional
class WbsService(
    private val access: ProjectAccessService,
    private val tasks: TaskRepository,
    private val dependencies: DependencyRepository,
    private val audit: AuditLogService,
    private val em: EntityManager,
    private val notifications: NotificationOutbox,
) {
    private fun load(id: String) = Wbs(tasks.findAllByProjectId(id), dependencies.findAllByProjectId(id))

    @Transactional(readOnly = true)
    fun read(id: String, actor: Actor): WbsView {
        val scope = access.requireRead(id, actor)
        return load(id).view(scope.version)
    }

    private fun progress(value: BigDecimal): Int {
        if (value < BigDecimal.ZERO || value > BigDecimal(100) || value.stripTrailingZeros().scale() > 2)
            throw PlmException.invalidInput(OUT_OF_RANGE, "progress", "진척률은 0~100 사이 소수 둘째 자리까지 입력하세요.")
        return value.movePointRight(2).intValueExact()
    }

    private fun requireAssignee(id: String, userId: String) {
        access.findMember(id, userId) ?: throw PlmException.invalidInput(REFERENCE_NOT_FOUND, "assigneeId", "활성 멤버가 아닙니다.")
    }

    private fun validate(row: Task, scope: LockedProjectScope) {
        if (row.title.isBlank() || row.title.length > 200) throw PlmException.invalidInput(OUT_OF_RANGE, "title", "제목은 1~200자입니다.")
        if (row.sortNo < 0) throw PlmException.invalidInput(OUT_OF_RANGE, "sortNo", "정렬 번호는 0 이상입니다.")
        if (row.weight <= BigDecimal.ZERO || row.weight > BigDecimal("99999999.99") || row.weight.stripTrailingZeros().scale() > 2)
            throw PlmException.invalidInput(OUT_OF_RANGE, "weight", "가중치는 0.01~99999999.99 사이 소수 둘째 자리까지 입력하세요.")
        if (row.startDate > row.endDate) throw PlmException.invalidInput(INVALID_DATE_RANGE, "endDate", "종료일을 확인하세요.")
        if (row.startDate < scope.startDate || row.endDate > scope.endDate)
            throw PlmException.invalidInput(TASK_OUT_OF_RANGE, "startDate", "프로젝트 기간을 벗어납니다.")
    }

    /** 그룹의 일정·진척률을 다시 계산해 저장하고 의존선까지 검증한 뒤 [taskId]의 결과를 돌려준다. */
    private fun settle(tree: Wbs, version: Long, taskId: String): TaskView {
        val result = tree.view(version, persistGroups = true).tasks.single { it.id == taskId }
        tree.validateFs()
        return result
    }

    private fun <T> finish(
        id: String, actor: Actor, taskId: String, action: String, result: T, before: String? = null, after: String? = null,
    ): ProjectWriteResponse<T> {
        audit.record(actor.userId, PmsRefs.scope(id), PmsRefs.task(taskId), action, before, after)
        return ProjectWriteResponse(id, access.finishWrite(id), result)
    }

    /** 감사에 남길 작업의 저장 값. 그룹의 진척률은 하위에서 계산하므로 `-`다. */
    private fun describe(row: Task) = listOf(
        "title" to row.title,
        "parent" to row.parentId,
        "sortNo" to row.sortNo,
        "assignee" to row.assigneeId,
        "startDate" to row.startDate,
        "endDate" to row.endDate,
        "weight" to row.weight.stripTrailingZeros().toPlainString(),
        "progress" to row.progress?.let { BigDecimal.valueOf(it.toLong(), 2).stripTrailingZeros().toPlainString() },
    ).joinToString(",") { (name, value) -> "$name=${value ?: "-"}" }

    /** 감사에 남길 의존선. 작업이 나중에 지워져도 무엇을 이었는지 알 수 있게 양쪽 작업을 적는다. */
    private fun describe(edge: Dependency, rows: Map<String, Task>): String {
        fun end(id: String) = rows.getValue(id).let {
            "(id=$id,title=${it.title},startDate=${it.startDate},endDate=${it.endDate},assignee=${it.assigneeId ?: "-"})"
        }
        return "predecessor=${end(edge.predecessorId)},successor=${end(edge.successorId)}"
    }

    fun create(id: String, actor: Actor, version: Long, input: TaskCreate): ProjectWriteResponse<TaskView> {
        lateinit var tree: Wbs
        val scope = access.lockForWrite(id, actor, version) {
            tree = load(id)
            input.parentId?.let(tree::task)
            it.requirePm()
        }
        scope.requireActive()
        input.assigneeId?.let { requireAssignee(id, it) }
        val task = Task(id, input.parentId, input.title, input.sortNo ?: throw PlmException.invalidInput("정렬 번호가 필요합니다."),
            input.assigneeId, input.startDate, input.endDate, input.weight, progress(input.progress))
        validate(task, scope)
        tree.tasks[task.id] = task
        val result = settle(tree, version, task.id)
        tasks.save(task)
        notifications.assigned(actor, null, task.assigneeId, PmsRefs.task(task.id), PmsRefs.scope(id), version)
        return finish(id, actor, task.id, "TASK_CREATED", result, after = describe(task))
    }

    fun patch(id: String, taskId: String, actor: Actor, version: Long, input: TaskPatch): ProjectWriteResponse<TaskView> {
        lateinit var tree: Wbs
        lateinit var row: Task
        val scope = access.lockForWrite(id, actor, version) {
            tree = load(id)
            row = tree.task(taskId)
            input.parent?.let(tree::task)
            if (!isOwnProgressUpdate(it, row, input, actor)) it.requirePm()
        }
        scope.requireActive()
        if (!input.structural() && input.progress == null) throw PlmException.invalidInput("변경할 필드가 필요합니다.")
        if (row.progress == null && (input.startDate != null || input.endDate != null || input.progress != null))
            throw PlmException.invalidInput(DERIVED_FIELD_READ_ONLY, "progress", "부모 일정과 진척률은 자동 계산됩니다.")
        val before = describe(row)
        val previousAssignee = row.assigneeId
        if (input.assign) {
            input.assignee?.let { requireAssignee(id, it) }
            row.assigneeId = input.assignee
        }
        if (input.move) row.parentId = input.parent
        input.title?.let { row.title = it }
        input.sortNo?.let { row.sortNo = it }
        input.startDate?.let { row.startDate = it }
        input.endDate?.let { row.endDate = it }
        input.weight?.let { row.weight = it }
        input.progress?.let { row.progress = progress(it) }
        validate(row, scope)
        val result = settle(tree, version, taskId)
        notifications.assigned(actor, previousAssignee, row.assigneeId, PmsRefs.task(taskId), PmsRefs.scope(id), version)
        return finish(id, actor, taskId, "TASK_UPDATED", result, before, describe(row))
    }

    /** MEMBER는 자신이 담당한 리프 작업의 진척률만 바꿀 수 있다. */
    private fun isOwnProgressUpdate(scope: LockedProjectScope, row: Task, input: TaskPatch, actor: Actor) =
        scope.role == ProjectRole.MEMBER && row.assigneeId == actor.userId && row.progress != null && !input.structural()

    fun delete(id: String, taskId: String, actor: Actor, version: Long): ProjectWriteResponse<DeletedResult> {
        lateinit var tree: Wbs
        val scope = access.lockForWrite(id, actor, version) {
            tree = load(id)
            tree.task(taskId)
            it.requirePm()
        }
        scope.requireActive()
        if (tree.tasks.values.any { it.parentId == taskId })
            conflict(ErrorCode.REFERENCE_IN_USE, TASK_HAS_CHILDREN, taskId, "하위 작업이 있습니다.")
        if (tree.dependencies.any { it.touches(taskId) })
            conflict(ErrorCode.REFERENCE_IN_USE, TASK_HAS_DEPENDENCIES, taskId, "의존선이 있습니다.")
        val before = describe(tree.task(taskId))
        em.remove(tree.tasks.remove(taskId))
        tree.view(version, true)
        return finish(id, actor, taskId, "TASK_DELETED", DeletedResult(taskId), before)
    }

    fun link(id: String, actor: Actor, version: Long, input: DependencyCreate): ProjectWriteResponse<DependencyView> {
        lateinit var tree: Wbs
        access.lockForWrite(id, actor, version) {
            tree = load(id)
            tree.task(input.predecessorId)
            tree.task(input.successorId)
            it.requirePm()
        }.requireActive()
        val edge = Dependency(id, input.predecessorId, input.successorId)
        if (tree.dependencies.any { it.predecessorId == edge.predecessorId && it.successorId == edge.successorId })
            throw PlmException.duplicate("이미 존재하는 의존선입니다.")
        tree.dependencies.add(edge)
        tree.validateFs()
        em.persist(edge)
        return finish(id, actor, edge.successorId, "DEPENDENCY_CREATED", edge.view(), after = describe(edge, tree.tasks))
    }

    fun unlink(id: String, edgeId: String, actor: Actor, version: Long): ProjectWriteResponse<DeletedResult> {
        lateinit var edge: Dependency
        access.lockForWrite(id, actor, version) { scope ->
            edge = EntityIds.findCanonical(edgeId) { dependencies.findById(it).orElse(null) }
                ?.takeIf { it.projectId == id } ?: throw PlmException.notFound()
            scope.requirePm()
        }.requireActive()
        val before = describe(edge, tasks.findAllById(listOf(edge.predecessorId, edge.successorId)).associateBy { it.id })
        em.remove(edge)
        return finish(id, actor, edge.successorId, "DEPENDENCY_DELETED", DeletedResult(edgeId), before)
    }
}

@RestController
@RequestMapping("/api/v1/projects/{id}")
class WbsController(private val service: WbsService) {
    @GetMapping("/wbs")
    fun read(@PathVariable id: String, actor: Actor) = service.read(id, actor)

    @PostMapping("/tasks")
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@PathVariable id: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: TaskCreate) =
        service.create(id, actor, expected.value, input)

    @PatchMapping("/tasks/{taskId}")
    fun patch(@PathVariable id: String, @PathVariable taskId: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: TaskPatch) =
        service.patch(id, taskId, actor, expected.value, input)

    @DeleteMapping("/tasks/{taskId}")
    fun delete(@PathVariable id: String, @PathVariable taskId: String, actor: Actor, expected: ExpectedVersion) =
        service.delete(id, taskId, actor, expected.value)

    @PostMapping("/dependencies")
    @ResponseStatus(HttpStatus.CREATED)
    fun link(@PathVariable id: String, actor: Actor, expected: ExpectedVersion, @RequestBody input: DependencyCreate) =
        service.link(id, actor, expected.value, input)

    @DeleteMapping("/dependencies/{edgeId}")
    fun unlink(@PathVariable id: String, @PathVariable edgeId: String, actor: Actor, expected: ExpectedVersion) =
        service.unlink(id, edgeId, actor, expected.value)
}
