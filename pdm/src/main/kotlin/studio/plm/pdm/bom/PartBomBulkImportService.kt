package studio.plm.pdm.bom

import jakarta.persistence.EntityManager
import jakarta.persistence.LockModeType
import org.hibernate.Session
import org.hibernate.engine.spi.EntityKey
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.RevisionService
import studio.plm.core.revision.RevisionView
import studio.plm.core.user.Actor
import studio.plm.pdm.api.BomLineInput
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmNumbers
import studio.plm.pdm.api.PdmQuantity
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.requireEditor
import studio.plm.pdm.part.PartFields
import studio.plm.pdm.part.PartService
import studio.plm.pdm.part.PdmPart
import studio.plm.pdm.part.PdmPartRevision
import studio.plm.pdm.part.PdmPartRevisionRepository
import java.math.BigDecimal

// docs/common/pdm-import.yaml과 1:1로 대응한다.

enum class ImportRowKind { NEW, UPDATE, UNCHANGED }

data class ImportCounts(val created: Int, val updated: Int, val unchanged: Int)

data class ImportSummary(val parts: ImportCounts, val boms: ImportCounts, val lines: ImportCounts)

/**
 * 오류가 없는 한 행. 값의 이름은 [ImportColumn.key]다. 품번은 언제나 담고, 변경 행은 바뀌는 값만 더 담는다.
 *
 * [before]는 신규 행에서 null이다.
 */
data class ImportRowView(
    val sheet: String,
    val row: Int,
    val kind: ImportRowKind,
    val before: Map<String, String?>?,
    val after: Map<String, String?>,
)

data class ImportPreview(
    val scopeVersion: Long,
    val fileSha256: String,
    val valid: Boolean,
    val summary: ImportSummary,
    val rows: List<ImportRowView>,
    val errors: List<ImportError>,
)

data class ImportResult(val scopeId: String, val scopeVersion: Long, val summary: ImportSummary)

/**
 * 품목과 EBOM 일괄 등록. 규칙과 저장 단계는 [PartService]와 [BomService]의 것을 그대로 쓰고, 여기서는 행을 대상에 맞추고 순서를 정한다.
 *
 * 파일에 없는 품목과 라인은 건드리지 않는다. 기존 자료는 종류마다 한 번에 읽고, 반영 한 번에 범위를 한 번 잠그고 버전을 1 올린다.
 */
@Service
class PartBomBulkImportService(
    private val access: PdmAccess,
    private val em: EntityManager,
    private val parts: PartService,
    private val partRevisions: PdmPartRevisionRepository,
    private val boms: BomService,
    private val bomRevisions: PdmBomRevisionRepository,
    private val lines: PdmBomLineRepository,
    private val revisions: RevisionService,
) {
    @Transactional(readOnly = true)
    fun requireTemplateAccess(scopeId: String, actor: Actor) {
        access.requireRead(scopeId, actor)
    }

    /** DB를 바꾸지 않는다. 버전과 자료를 같은 읽기 시점에서 본다. */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    internal fun preview(scopeId: String, actor: Actor, fileSha256: String, parsed: ParsedImport): ImportPreview {
        val scope = access.requireRead(scopeId, actor)
        if (scope.role?.canEdit != true) throw PlmException.forbidden()
        val plan = plan(scopeId, actor, parsed)
        val errors = (plan.errors + cycles(scopeId, plan)).sortedWith(ROW_ORDER)
        return ImportPreview(scope.version, fileSha256, errors.isEmpty(), plan.summary(errors), plan.views(errors), errors)
    }

    /**
     * 파일을 처음부터 다시 검증하고 모두 저장하거나 모두 취소한다.
     *
     * 범위(404) → 멤버·편집 역할·소유자(403) → 버전(409) → 행 오류·변경 미확인(400) → 순환(409) 순으로 확인한다.
     */
    @Transactional
    internal fun commit(scopeId: String, actor: Actor, expected: Long, confirmUpdates: Boolean, parsed: ParsedImport): ImportResult {
        lateinit var plan: ImportPlan
        access.lockForWrite(scopeId, actor, expected) { locked ->
            locked.requireEditor()
            plan = plan(scopeId, actor, parsed)
            if (plan.errors.any { it.code == NOT_OWNER }) throw PlmException.forbidden("초안 소유자만 변경할 수 있습니다.")
        }
        if (plan.errors.isNotEmpty()) {
            throw PlmException.invalidInput("엑셀의 오류를 고친 뒤 다시 올리세요.", *plan.errors.sortedWith(ROW_ORDER).map { it.toViolation() }.toTypedArray())
        }
        val kinds = plan.views().map { it.kind }
        if (kinds.all { it == ImportRowKind.UNCHANGED }) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "file", "새로 등록하거나 바꿀 내용이 없습니다.")
        }
        if (ImportRowKind.UPDATE in kinds && !confirmUpdates) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "confirmUpdates", "기존 자료의 변경을 확인해야 반영할 수 있습니다.")
        }
        val cycles = cycles(scopeId, plan)
        if (cycles.isNotEmpty()) {
            throw PlmException(ErrorCode.BOM_CYCLE, "BOM에 직접·간접 순환을 만들 수 없습니다.", cycles.map { it.toViolation() })
        }
        val summary = plan.summary()
        lockTargets(plan)
        writeParts(scopeId, actor, plan)
        writeBoms(scopeId, actor, plan)
        return ImportResult(scopeId, access.finishWrite(scopeId), summary)
    }

    // ---- 계획 ----

    /** 파일이나 범위에 있는 품목. 저장하기 전의 새 품목은 [existing]이 없다. */
    private class PlannedPart(val number: String) {
        var existing: PdmPart? = null
        var latest: RevisionView? = null
        var attributes: PdmPartRevision? = null

        /** 품번이 올바른 품목 행이 파일에 있다. 그 행에 다른 오류가 있어도 BOM 행의 오류로 번지지 않게 한다. */
        var inFile = false
        val exists get() = existing != null || inFile
        val key get() = existing?.id ?: "new-part:$number"
    }

    private class PlannedPartRow(
        val row: ImportRow,
        val part: PlannedPart,
        val fields: PartFields,
        val kind: ImportRowKind,
        val before: PartFields?,
    )

    private class PlannedLine(
        val row: ImportRow,
        val child: PlannedPart,
        val quantity: BigDecimal,
        val unit: String,
        val note: String?,
        /** 바꾸거나 그대로 둘 기존 라인. 새 라인이면 null이다. */
        val target: PdmBomLine?,
        val kind: ImportRowKind,
    )

    /** 이미 있는 EBOM의 최신 개정. */
    private class ExistingBom(val view: PdmBomView, val core: RevisionView, val row: PdmBomRevision, val lines: List<PdmBomLine>)

    /** @property saved 이미 있는 EBOM이거나, 새 EBOM이면 만든 뒤에 채운다. */
    private class PlannedBom(val parent: PlannedPart, var saved: ExistingBom?) {
        val isNew = saved == null
        val lines = mutableListOf<PlannedLine>()
        val changed get() = isNew || lines.any { it.kind != ImportRowKind.UNCHANGED }
        val revisionKey get() = saved?.row?.id ?: "new-bom:${parent.number}"
        val newLines get() = lines.filter { it.target == null }
    }

    private class ImportPlan(
        val errors: List<ImportError>,
        val partRows: List<PlannedPartRow>,
        val boms: List<PlannedBom>,
        /** 품목 ID → 범위에 있는 그 품목의 EBOM. 파일이 바꾸지 않는 하위 BOM을 고정할 때 쓴다. */
        val existingBoms: Map<String, ExistingBom>,
    ) {
        private val bomsByParent = boms.associateBy { it.parent }

        /** 새 라인의 자품목이 최신 개정을 루트로 쓰는 EBOM을 가지면 그 BOM이다. */
        fun childBom(child: PlannedPart): PlannedBom? {
            val planned = bomsByParent[child]
            if (planned?.isNew == true) return planned
            val existing = child.existing?.let { existingBoms[it.id] } ?: return null
            if (existing.row.rootPartRevisionId != child.latest?.id) return null
            return planned ?: PlannedBom(child, existing)
        }

        /**
         * [failures]가 가리키는 행은 뺀다. 순환은 계획을 세운 뒤에 찾으므로 미리보기는 순환까지 더한 최종 오류를 넘긴다.
         */
        fun views(failures: List<ImportError> = errors): List<ImportRowView> {
            val failedRows = rowsOf(failures)
            val partViews = partRows.map { planned ->
                val fields = planned.fields
                view(
                    planned.row, planned.kind, mapOf(ImportColumn.NUMBER to planned.part.number),
                    mapOf(ImportColumn.NAME to fields.name, ImportColumn.DESCRIPTION to fields.description, ImportColumn.UNIT to fields.unit),
                    planned.before?.let {
                        mapOf(ImportColumn.NAME to it.name, ImportColumn.DESCRIPTION to it.description, ImportColumn.UNIT to it.unit)
                    },
                )
            }
            val lineViews = boms.flatMap { bom -> bom.lines.map { bom to it } }.sortedBy { (_, line) -> line.row.number }.map { (bom, line) ->
                view(
                    line.row, line.kind, mapOf(ImportColumn.PARENT_NUMBER to bom.parent.number, ImportColumn.CHILD_NUMBER to line.child.number),
                    mapOf(ImportColumn.QUANTITY to PdmQuantity.format(line.quantity), ImportColumn.UNIT to line.unit, ImportColumn.NOTE to line.note),
                    line.target?.let {
                        mapOf(ImportColumn.QUANTITY to PdmQuantity.format(it.quantity), ImportColumn.UNIT to it.unit, ImportColumn.NOTE to it.note)
                    },
                )
            }
            return (partViews + lineViews).filterNot { (it.sheet to it.row) in failedRows }
        }

        private fun view(
            row: ImportRow,
            kind: ImportRowKind,
            identity: Map<ImportColumn, String>,
            after: Map<ImportColumn, String?>,
            before: Map<ImportColumn, String?>?,
        ): ImportRowView {
            fun named(values: Map<ImportColumn, String?>) = (identity + values).mapKeys { it.key.key }
            if (before == null) return ImportRowView(row.sheet.title, row.number, kind, null, named(after))
            val changed = after.keys.filter { before[it] != after[it] }.toSet()
            return ImportRowView(row.sheet.title, row.number, kind, named(before.filterKeys { it in changed }), named(after.filterKeys { it in changed }))
        }

        /** 오류가 있는 행은 세지 않는다. BOM도 남은 행만 보고 나눈다. */
        fun summary(failures: List<ImportError> = errors): ImportSummary {
            val failedRows = rowsOf(failures)
            val (partViews, lineViews) = views(failures).partition { it.sheet == ImportSheet.PARTS.title }
            val bomKinds = boms.mapNotNull { bom ->
                val left = bom.lines.filter { (it.row.sheet.title to it.row.number) !in failedRows }
                when {
                    left.isEmpty() -> null
                    bom.isNew -> ImportRowKind.NEW
                    left.any { it.kind != ImportRowKind.UNCHANGED } -> ImportRowKind.UPDATE
                    else -> ImportRowKind.UNCHANGED
                }
            }
            return ImportSummary(count(partViews.map { it.kind }), count(bomKinds), count(lineViews.map { it.kind }))
        }

        private fun rowsOf(failures: List<ImportError>) = failures.map { it.sheet to it.row }.toSet()

        private fun count(kinds: List<ImportRowKind>) = ImportCounts(
            kinds.count { it == ImportRowKind.NEW }, kinds.count { it == ImportRowKind.UPDATE }, kinds.count { it == ImportRowKind.UNCHANGED },
        )
    }

    private class RowChecker(initial: List<ImportError>) {
        val errors = initial.toMutableList()

        fun fail(row: ImportRow, column: ImportColumn?, code: String, message: String) {
            errors += ImportError(row.sheet.title, row.number, column?.title, code, message)
        }

        fun fail(row: ImportRow, column: ImportColumn?, code: ViolationCode, message: String) = fail(row, column, code.name, message)

        /** 비어 있는 필수 셀을 알린다. 읽지 못한 셀은 이미 알렸다. */
        fun requireFilled(row: ImportRow) = row.sheet.columns
            .filter { it.required && it !in row.values && it !in row.unreadable }
            .forEach { fail(row, it, ViolationCode.REQUIRED, "필수 값입니다.") }

        /** 기존 규칙이 거절한 이유를 그 셀의 오류로 바꾼다. 비었거나 읽지 못한 셀의 오류는 되풀이하지 않는다. */
        fun <T> rule(row: ImportRow, columnOf: (String?) -> ImportColumn, block: () -> T): T? = try {
            block()
        } catch (e: PlmException) {
            if (e.code != ErrorCode.INVALID_INPUT) throw e
            e.violations.forEach { violation ->
                val column = columnOf(violation.field)
                if (!column.required || column in row.values) fail(row, column, violation.code, violation.message)
            }
            null
        }

        fun number(row: ImportRow, column: ImportColumn): String? {
            val raw = row.values[column] ?: return null
            return rule(row, { column }) { PdmNumbers.normalize(raw, column.key) }
        }
    }

    private fun plan(scopeId: String, actor: Actor, parsed: ParsedImport): ImportPlan {
        val checker = RowChecker(parsed.errors)
        parsed.rows.forEach(checker::requireFilled)
        val partNumbers = parsed.rowsOf(ImportSheet.PARTS).associateWith { checker.number(it, ImportColumn.NUMBER) }
        val lineNumbers = parsed.rowsOf(ImportSheet.BOM).associateWith {
            checker.number(it, ImportColumn.PARENT_NUMBER) to checker.number(it, ImportColumn.CHILD_NUMBER)
        }
        val known = loadParts(scopeId, partNumbers.values.filterNotNull() + lineNumbers.values.flatMap { listOfNotNull(it.first, it.second) })
        partNumbers.values.filterNotNull().forEach { known.getValue(it).inFile = true }
        val partRows = planParts(actor, partNumbers, known, checker)
        val existingBoms = loadBoms(scopeId, known.values.mapNotNull { it.existing?.id })
        val plannedBoms = planLines(actor, lineNumbers, known, existingBoms, checker)
        return ImportPlan(checker.errors, partRows, plannedBoms, existingBoms)
    }

    private fun loadParts(scopeId: String, numbers: List<String>): Map<String, PlannedPart> {
        val known = numbers.distinct().associateWith(::PlannedPart)
        if (known.isEmpty()) return known
        val found = em.createQuery("select p from PdmPart p where p.scopeId = :scopeId and p.number in :numbers", PdmPart::class.java)
            .setParameter("scopeId", scopeId).setParameter("numbers", known.keys).resultList
        val latest = revisions.findLatest(ModuleCodes.PDM, PdmRefs.PART, found.map { it.id })
        val attributes = partRevisions.findAllById(latest.values.map { it.id }).associateBy { it.id }
        found.forEach { part ->
            known.getValue(part.number).apply {
                existing = part
                this.latest = latest[part.id] ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
                this.attributes = attributes[this.latest!!.id] ?: throw PlmException.notFound("품목 개정을 찾을 수 없습니다.")
            }
        }
        return known
    }

    private fun loadBoms(scopeId: String, partIds: List<String>): Map<String, ExistingBom> {
        if (partIds.isEmpty()) return emptyMap()
        val views = em.createQuery(
            "select b from PdmBomView b where b.scopeId = :scopeId and b.usage = :usage and b.rootPartId in :partIds", PdmBomView::class.java,
        ).setParameter("scopeId", scopeId).setParameter("usage", BomUsage.EBOM).setParameter("partIds", partIds).resultList
        if (views.isEmpty()) return emptyMap()
        val latest = revisions.findLatest(ModuleCodes.PDM, PdmRefs.BOM, views.map { it.id })
        val rows = bomRevisions.findAllById(latest.values.map { it.id }).associateBy { it.id }
        val saved = lines.findAllByBomRevisionIdIn(rows.keys).groupBy { it.bomRevisionId }
        return views.associate { view ->
            val core = latest[view.id] ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
            val row = rows[core.id] ?: throw PlmException.notFound("BOM 개정을 찾을 수 없습니다.")
            view.rootPartId to ExistingBom(view, core, row, saved[row.id].orEmpty().sortedWith(compareBy({ it.sortNo }, { it.lineKey })))
        }
    }

    private fun planParts(
        actor: Actor,
        numbers: Map<ImportRow, String?>,
        known: Map<String, PlannedPart>,
        checker: RowChecker,
    ): List<PlannedPartRow> {
        val firstRows = mutableMapOf<String, Int>()
        return numbers.mapNotNull { (row, number) ->
            val part = number?.let(known::getValue)
            // 빈 설명은 지우라는 뜻이 아니다.
            val description = row.values[ImportColumn.DESCRIPTION] ?: part?.attributes?.description
            val fields = checker.rule(row, { field -> PART_FIELDS.getValue(field) }) {
                parts.normalize(row.values[ImportColumn.NAME].orEmpty(), description, row.values[ImportColumn.UNIT].orEmpty())
            }
            if (part == null) return@mapNotNull null
            val first = firstRows.putIfAbsent(part.number, row.number)
            if (first != null) {
                checker.fail(row, ImportColumn.NUMBER, ViolationCode.DUPLICATE_VALUE, "${first}행과 품번이 같습니다. 한 행만 남기세요.")
                return@mapNotNull null
            }
            if (fields == null) return@mapNotNull null
            val before = part.attributes?.let { PartFields(it.name, it.description, it.unit) }
            val kind = kindOf(before, fields)
            if (kind == ImportRowKind.UPDATE) {
                requireEditable(row, ImportColumn.NUMBER, part.existing!!.ownerId, actor, checker) { parts.requireEditable(part.latest!!) }
            }
            PlannedPartRow(row, part, fields, kind, before)
        }
    }

    private fun kindOf(before: Any?, after: Any) = when (before) {
        null -> ImportRowKind.NEW
        after -> ImportRowKind.UNCHANGED
        else -> ImportRowKind.UPDATE
    }

    /** 소유자를 먼저, 상태를 다음에 본다. 화면의 편집과 같은 순서다. */
    private fun requireEditable(row: ImportRow, column: ImportColumn, ownerId: String, actor: Actor, checker: RowChecker, state: () -> Unit) {
        if (ownerId != actor.userId) {
            checker.fail(row, column, NOT_OWNER, "소유자만 변경할 수 있습니다. 소유자에게 요청하세요.")
            return
        }
        try {
            state()
        } catch (e: PlmException) {
            if (e.code != ErrorCode.INVALID_TRANSITION) throw e
            checker.fail(row, column, ViolationCode.REVISION_NOT_EDITABLE, e.message)
        }
    }

    private fun planLines(
        actor: Actor,
        numbers: Map<ImportRow, Pair<String?, String?>>,
        known: Map<String, PlannedPart>,
        existingBoms: Map<String, ExistingBom>,
        checker: RowChecker,
    ): List<PlannedBom> {
        val firstRows = mutableMapOf<Pair<String, String>, Int>()
        val planned = linkedMapOf<PlannedPart, PlannedBom>()
        val linesByChild = mutableMapOf<ExistingBom, Map<String, List<PdmBomLine>>>()
        numbers.forEach { (row, pair) ->
            val quantity = row.values[ImportColumn.QUANTITY]?.let { raw ->
                checker.rule(row, { ImportColumn.QUANTITY }) { PdmQuantity.parse(raw, ImportColumn.QUANTITY.key) }
            }
            val unit = row.values[ImportColumn.UNIT]?.let { raw ->
                checker.rule(row, { ImportColumn.UNIT }) { boms.normalizeUnit(raw, ImportColumn.UNIT.key) }
            }
            val noteFailures = checker.errors.size
            val note = checker.rule(row, { ImportColumn.NOTE }) { boms.normalizeNote(row.values[ImportColumn.NOTE], ImportColumn.NOTE.key) }
            val noteOk = checker.errors.size == noteFailures && ImportColumn.NOTE !in row.unreadable
            val parent = existingPart(row, ImportColumn.PARENT_NUMBER, pair.first, known, checker)
            val child = existingPart(row, ImportColumn.CHILD_NUMBER, pair.second, known, checker)
            if (parent == null || child == null) return@forEach
            val first = firstRows.putIfAbsent(parent.number to child.number, row.number)
            if (first != null) {
                checker.fail(row, ImportColumn.CHILD_NUMBER, ViolationCode.DUPLICATE_VALUE, "${first}행과 모품번·자품번이 같습니다. 한 행만 남기세요.")
                return@forEach
            }
            if (quantity == null || unit == null || !noteOk) return@forEach

            val existing = parent.existing?.let { existingBoms[it.id] }
            val same = existing?.let { bom -> linesByChild.getOrPut(bom) { bom.lines.groupBy { it.childPartId } }[child.existing?.id] }.orEmpty()
            fun unchanged(line: PdmBomLine) = line.quantity.compareTo(quantity) == 0 && line.unit == unit && (note == null || line.note == note)
            val kind = when {
                same.isEmpty() -> ImportRowKind.NEW
                same.all(::unchanged) -> ImportRowKind.UNCHANGED
                else -> ImportRowKind.UPDATE
            }
            if (kind == ImportRowKind.UPDATE && same.size > 1) {
                checker.fail(
                    row, ImportColumn.CHILD_NUMBER, ViolationCode.DUPLICATE_VALUE,
                    "이 자품번이 기존 BOM에 ${same.size}번 있어 어느 라인인지 알 수 없습니다. 화면에서 편집하세요.",
                )
                return@forEach
            }
            if (existing != null && kind != ImportRowKind.UNCHANGED) {
                requireEditable(row, ImportColumn.PARENT_NUMBER, existing.view.ownerId, actor, checker) { boms.requireEditable(existing.core) }
            }
            val target = same.firstOrNull()
            planned.getOrPut(parent) { PlannedBom(parent, existing) }.lines +=
                PlannedLine(row, child, quantity, unit, note ?: target?.note, target, kind)
        }
        planned.values.forEach { bom ->
            if (nextSortNo(bom, bom.newLines.size) == null) {
                bom.newLines.forEach {
                    checker.fail(it.row, ImportColumn.PARENT_NUMBER, ViolationCode.OUT_OF_RANGE, "기존 BOM의 순번이 너무 커서 뒤에 추가할 수 없습니다. 화면에서 순번을 고치세요.")
                }
            }
        }
        return planned.values.toList()
    }

    private fun existingPart(
        row: ImportRow,
        column: ImportColumn,
        number: String?,
        known: Map<String, PlannedPart>,
        checker: RowChecker,
    ): PlannedPart? {
        val part = number?.let(known::getValue) ?: return null
        if (part.exists) return part
        checker.fail(row, column, ViolationCode.REFERENCE_NOT_FOUND, "'${ImportSheet.PARTS.title}' 시트와 이 범위에 없는 품번입니다.")
        return null
    }

    /** 새 라인 [count]개를 기존 라인 뒤에 붙일 때 첫 순번. 화면이 받는 범위를 넘으면 null이다. */
    private fun nextSortNo(bom: PlannedBom, count: Int): Int? {
        val last = bom.saved?.lines?.maxOfOrNull { it.sortNo }?.toLong() ?: 0L
        return (last + SORT_STEP).takeIf { count == 0 || last + SORT_STEP * count <= MAX_SORT_NO }?.toInt()
    }

    /** 바뀌는 모든 EBOM과 기존 EBOM을 합친 구조에서 순환을 만드는 행을 찾는다. */
    private fun cycles(scopeId: String, plan: ImportPlan): List<ImportError> {
        val changed = plan.boms.filter { it.changed }
        if (changed.isEmpty()) return emptyList()
        val proposed = changed.map { bom ->
            val kept = bom.saved?.lines.orEmpty().map { ProposedLine(it.childPartId, it.childBomRevisionId) }
            val added = bom.newLines.map { ProposedLine(it.child.key, plan.childBom(it.child)?.revisionKey) }
            ProposedBom(bom.parent.key, bom.revisionKey, kept + added)
        }
        return boms.findCycles(scopeId, proposed).flatMapIndexed { index, found ->
            val bom = changed[index]
            val keptLines = bom.saved?.lines.orEmpty()
            val rowsByLine = bom.lines.filter { it.target != null }.associateBy { it.target!!.id }
            found.map { position ->
                val planned = keptLines.getOrNull(position)?.let { rowsByLine[it.id] } ?: bom.newLines.getOrNull(position - keptLines.size)
                // 파일에 없는 라인이 순환이면 그 BOM을 바꾸는 첫 행에 알린다.
                (planned ?: bom.lines.first { it.kind != ImportRowKind.UNCHANGED }).row
            }.distinct().map {
                ImportError(
                    it.sheet.title, it.number, ImportColumn.CHILD_NUMBER.title, ViolationCode.COMPONENT_CYCLE.name, "품목 순환을 만들 수 없습니다.",
                )
            }
        }
    }

    private fun ImportError.toViolation() =
        Violation(ViolationCode.valueOf(code), message, listOfNotNull("$sheet!$row", column).joinToString(":"))

    // ---- 저장 ----

    /** 바꿀 기존 대상을 BOM → 품목 순으로, 유형마다 마스터와 최신 개정을 ID 오름차순으로 잠근다. */
    private fun lockTargets(plan: ImportPlan) {
        val changedBoms = plan.boms.filter { it.changed }.mapNotNull { it.saved }
        lockMasters("PdmBomView", changedBoms.map { it.view.id })
        revisions.lockAll(changedBoms.map { it.core.id })
        val changedParts = plan.partRows.filter { it.kind == ImportRowKind.UPDATE }.map { it.part }
        lockMasters("PdmPart", changedParts.map { it.existing!!.id })
        revisions.lockAll(changedParts.map { it.latest!!.id })
    }

    private fun lockMasters(entity: String, ids: List<String>) {
        if (ids.isEmpty()) return
        val locked = em.createQuery("select e from $entity e where e.id in :ids order by e.id", Any::class.java)
            .setParameter("ids", ids).setLockMode(LockModeType.PESSIMISTIC_WRITE).resultList
        if (locked.size != ids.size) throw PlmException.notFound()
    }

    /**
     * 한 건씩 저장하되 [CHUNK]건마다 그사이 새로 저장한 엔티티를 영속성 컨텍스트에서 뺀다.
     *
     * 저장 본체가 건마다 flush하고 flush는 담긴 엔티티를 모두 살펴보므로, 쌓아 두면 시간이 행 수의 제곱으로 는다.
     * 그 전부터 있던 범위와 기존 대상은 남긴다.
     */
    private fun <T> writeInChunks(items: List<T>, write: (T) -> Unit) {
        val session = em.unwrap(Session::class.java)
        val before = session.statistics.entityKeys.toSet()
        items.chunked(CHUNK).forEach { chunk ->
            chunk.forEach(write)
            em.flush()
            session.statistics.entityKeys.filterNot { it in before }.forEach {
                val key = it as EntityKey
                session.detach(session.getReference(key.entityName, key.identifier))
            }
        }
    }

    private fun writeParts(scopeId: String, actor: Actor, plan: ImportPlan) {
        writeInChunks(plan.partRows) { planned ->
            val part = planned.part
            when (planned.kind) {
                ImportRowKind.NEW -> parts.insert(scopeId, actor, part.number, planned.fields).let {
                    part.existing = it.part
                    part.latest = it.revision
                    part.attributes = it.attributes
                }
                ImportRowKind.UPDATE -> parts.update(scopeId, actor, part.attributes!!, planned.fields)
                ImportRowKind.UNCHANGED -> Unit
            }
        }
    }

    /** 하위 BOM을 먼저 만들고, 기존 라인과 합친 라인 전체를 저장한다. 감사에 쓸 전후 값은 한 번에 읽는다. */
    private fun writeBoms(scopeId: String, actor: Actor, plan: ImportPlan) {
        val changed = plan.boms.filter { it.changed }
        if (changed.isEmpty()) return
        // 하위 BOM을 정할 때 새 BOM인지 보므로 저장하기 전에 모두 정한다.
        val childBoms = changed.flatMap { it.newLines }.associateWith { plan.childBom(it.child) }
        writeInChunks(childrenFirst(changed.filter { it.isNew }, childBoms)) { bom ->
            val created = boms.insert(scopeId, actor, bom.parent.existing!!, bom.parent.latest!!.id)
            bom.saved = ExistingBom(created.bom, created.core, created.row, emptyList())
        }
        val updated = changed.filterNot { it.isNew }.map { it.saved!! }
        val before = views(updated.flatMap { it.lines })

        val inputs = changed.associateWith { bom -> mergedInputs(bom, childBoms) }
        val references = boms.requireLineReferencesInScope(scopeId, inputs.values.flatten())
        inputs.forEach { (bom, merged) ->
            val saved = bom.saved!!
            val draft = BomDraft(saved.view, saved.core, saved.row, saved.lines.associateBy { it.lineKey }, references)
            boms.applyLines(saved.row.id, draft.existing, boms.validateLines(scopeId, merged, draft))
        }
        lines.flush()

        val after = if (updated.isEmpty()) emptyMap() else views(lines.findAllByBomRevisionIdIn(updated.map { it.row.id }))
        updated.forEach {
            val rootRevisionId = it.row.rootPartRevisionId
            val change = BomChangeSummary.of(rootRevisionId, before[it.row.id].orEmpty(), rootRevisionId, after[it.row.id].orEmpty())
            boms.recordUpdated(scopeId, actor, it.view.id, change)
        }
    }

    private fun views(rows: List<PdmBomLine>) = boms.toLineViews(rows, BomUsage.EBOM).let { views ->
        rows.groupBy({ it.bomRevisionId }, { views.getValue(it.id) })
    }

    /** 순환이 없는 것을 확인한 뒤에 부른다. 깊은 구조에서 호출 스택이 넘치지 않도록 반복문으로 돈다. */
    private fun childrenFirst(created: List<PlannedBom>, childBoms: Map<PlannedLine, PlannedBom?>): List<PlannedBom> {
        val pending = created.toMutableSet()
        val ordered = linkedSetOf<PlannedBom>()
        created.forEach { start ->
            val stack = ArrayDeque(listOf(start))
            while (stack.isNotEmpty()) {
                val bom = stack.last()
                if (pending.remove(bom)) {
                    bom.newLines.mapNotNull { childBoms[it] }.filterTo(stack) { it in pending }
                } else {
                    ordered += stack.removeLast()
                }
            }
        }
        return ordered.toList()
    }

    /** 기존 라인은 키·순번·고정 개정을 그대로 두고, 새 라인은 최신 개정을 고정해 뒤에 붙인다. */
    private fun mergedInputs(bom: PlannedBom, childBoms: Map<PlannedLine, PlannedBom?>): List<BomLineInput> {
        val changes = bom.lines.filter { it.kind == ImportRowKind.UPDATE }.associateBy { it.target!!.id }
        val kept = bom.saved!!.lines.map { line ->
            val change = changes[line.id]
            BomLineInput(
                lineKey = line.lineKey,
                sortNo = line.sortNo,
                childPartId = line.childPartId,
                childPartRevisionId = line.childPartRevisionId,
                childBomRevisionId = line.childBomRevisionId,
                quantity = PdmQuantity.format(change?.quantity ?: line.quantity),
                unit = change?.unit ?: line.unit,
                note = if (change == null) line.note else change.note,
            )
        }
        val first = nextSortNo(bom, bom.newLines.size)!!
        val added = bom.newLines.mapIndexed { index, line ->
            BomLineInput(
                sortNo = first + SORT_STEP * index,
                childPartId = line.child.existing!!.id,
                childPartRevisionId = line.child.latest!!.id,
                childBomRevisionId = childBoms[line]?.saved?.row?.id,
                quantity = PdmQuantity.format(line.quantity),
                unit = line.unit,
                note = line.note,
            )
        }
        return kept + added
    }

    private companion object {
        /** 화면에서 만드는 라인의 순번 간격과 같다. */
        const val SORT_STEP = 10

        const val CHUNK = 50

        /** 화면이 받는 가장 큰 순번. 넘으면 그 BOM을 화면에서 저장할 수 없다. */
        const val MAX_SORT_NO = 999_999_999L
        val ROW_ORDER = compareBy<ImportError>({ it.sheet != ImportSheet.PARTS.title }, { it.row })

        /** 소유자가 아니면 미리보기는 행 오류, 반영은 같은 이름의 403이다. */
        val NOT_OWNER = ErrorCode.FORBIDDEN.name
        val PART_FIELDS = mapOf<String?, ImportColumn>(
            "name" to ImportColumn.NAME, "description" to ImportColumn.DESCRIPTION, "unit" to ImportColumn.UNIT,
        )
    }
}
