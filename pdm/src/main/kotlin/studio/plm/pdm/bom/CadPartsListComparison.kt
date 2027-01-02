package studio.plm.pdm.bom

import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import studio.plm.pdm.api.BomLineView
import studio.plm.pdm.api.BomUsage
import studio.plm.pdm.api.CadComparison
import studio.plm.pdm.api.CadComparisonCadRow
import studio.plm.pdm.api.CadComparisonEbomLine
import studio.plm.pdm.api.CadComparisonGroup
import studio.plm.pdm.api.CadComparisonRequest
import studio.plm.pdm.api.CadComparisonRowInput
import studio.plm.pdm.api.CadComparisonStatus
import studio.plm.pdm.api.PdmItemResponse
import studio.plm.pdm.api.PdmNumbers
import java.math.BigDecimal

/** 검증을 마친 CAD 행. [partNumber]는 PLM 품번과 같은 규칙으로 맞춘 비교용 표기이고 원문은 [source]에 그대로 둔다. */
internal class CadPart(val partNumber: String, val quantity: BigDecimal, val source: CadComparisonCadRow)

/** CAD 부품 목록과 BOM 직접 라인의 비교 규칙. DB를 모르고 수량을 합치거나 단위를 환산하지 않는다. */
internal object CadPartsListComparison {
    private const val MAX_ROWS = 2000
    private const val MAX_PART_NUMBER = 128
    private const val MAX_UNIT = 32

    /** CAD 수량은 저장하지 않으므로 [studio.plm.pdm.api.PdmQuantity]보다 넓게 받는다. */
    private val QUANTITY = Regex("[0-9]{1,18}(\\.[0-9]{1,9})?")

    /** 앞 행의 오류를 먼저 보고하며 하나라도 잘못되면 전체를 거절한다. 문구에는 파일의 행 번호만 넣고 값은 넣지 않는다. */
    fun validate(rows: List<CadComparisonRowInput?>): List<CadPart> {
        if (rows.isEmpty()) throw PlmException.invalidInput(ViolationCode.REQUIRED, "rows", "비교할 CAD 행이 없습니다.")
        if (rows.size > MAX_ROWS) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "rows", "CAD 행은 ${MAX_ROWS}개를 넘을 수 없습니다.")
        }
        val seen = mutableSetOf<Int>()
        return rows.mapIndexed { index, row ->
            val field = "rows[$index]"
            if (row == null) throw PlmException.invalidInput(ViolationCode.REQUIRED, field, "${index + 1}번째 CAD 행이 비어 있습니다.")
            if (row.rowNumber <= 0) {
                throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "$field.rowNumber", "${index + 1}번째 CAD 행의 행 번호는 1 이상이어야 합니다.")
            }
            fun reject(code: ViolationCode, name: String, message: String): Nothing =
                throw PlmException.invalidInput(code, "$field.$name", "CAD ${row.rowNumber}행: $message")

            if (!seen.add(row.rowNumber)) reject(ViolationCode.DUPLICATE_VALUE, "rowNumber", "행 번호가 중복됐습니다.")
            val partNumber = row.partNumber.trim()
            if (partNumber.isEmpty()) reject(ViolationCode.REQUIRED, "partNumber", "품번이 없습니다.")
            if (partNumber.length > MAX_PART_NUMBER) reject(ViolationCode.OUT_OF_RANGE, "partNumber", "품번은 ${MAX_PART_NUMBER}자 이하입니다.")
            if (!QUANTITY.matches(row.quantity)) {
                reject(ViolationCode.INVALID_FORMAT, "quantity", "수량은 정수부 18자리, 소수부 9자리 이하의 10진수입니다.")
            }
            val quantity = BigDecimal(row.quantity)
            if (quantity.signum() <= 0) reject(ViolationCode.OUT_OF_RANGE, "quantity", "수량은 0보다 커야 합니다.")
            val unit = row.unit?.takeIf { it.isNotBlank() }
            if (unit != null && unit.trim().length > MAX_UNIT) reject(ViolationCode.OUT_OF_RANGE, "unit", "단위는 ${MAX_UNIT}자 이하입니다.")
            CadPart(PdmNumbers.canonical(partNumber), quantity, CadComparisonCadRow(row.rowNumber, row.partNumber, row.quantity, unit))
        }
    }

    /** 비교용 표기가 같은 품번마다 한 묶음이다. 품번 오름차순이며 묶음 안은 CAD 행 번호순과 BOM의 행 순서다. */
    fun compare(cad: List<CadPart>, ebom: List<BomLineView>): List<CadComparisonGroup> {
        val cadByPart = cad.groupBy { it.partNumber }
        val ebomByPart = ebom.groupBy { PdmNumbers.canonical(it.childPartNumber) }
        return (cadByPart.keys + ebomByPart.keys).sorted().map { partNumber ->
            val cadRows = cadByPart[partNumber].orEmpty().sortedBy { it.source.rowNumber }
            val lines = ebomByPart[partNumber].orEmpty().sortedWith(compareBy({ it.sortNo }, { it.lineKey }))
            CadComparisonGroup(
                partNumber = partNumber,
                status = status(cadRows, lines),
                cad = cadRows.map { it.source },
                ebom = lines.map { ebomLine(it) },
            )
        }
    }

    /** BOM 상세가 이미 읽은 값만 옮긴다. 라인마다 다시 조회하지 않는다. */
    private fun ebomLine(line: BomLineView) = CadComparisonEbomLine(
        lineKey = line.lineKey,
        sortNo = line.sortNo,
        partNumber = line.childPartNumber,
        childPartRevisionId = line.childPartRevisionId,
        childPartRevisionLabel = line.childPartRevisionLabel,
        childPartIteration = line.childPartIteration,
        quantity = line.quantity,
        unit = line.unit,
        note = line.note,
    )

    /** 어느 쪽이든 품번이 반복되면 짝을 추정하지 않는다. 한쪽에만 있어도 마찬가지다. */
    private fun status(cad: List<CadPart>, ebom: List<BomLineView>): CadComparisonStatus {
        if (cad.size > 1 || ebom.size > 1) return CadComparisonStatus.DUPLICATE
        val line = ebom.singleOrNull() ?: return CadComparisonStatus.CAD_ONLY
        val row = cad.singleOrNull() ?: return CadComparisonStatus.EBOM_ONLY
        val unit = row.source.unit
        return when {
            unit != null && line.unit.isNotBlank() && !unit.trim().equals(line.unit.trim(), ignoreCase = true) -> CadComparisonStatus.UNIT_DIFFERENCE
            row.quantity.compareTo(BigDecimal(line.quantity)) != 0 -> CadComparisonStatus.QUANTITY_DIFFERENCE
            else -> CadComparisonStatus.MATCH
        }
    }
}

/** 요청으로 받은 CAD 부품 목록을 저장된 EBOM 개정 하나와 비교한다. 목록을 저장하거나 기록하지 않고 상태·감사·scopeVersion을 바꾸지 않는다. */
@Service
class CadPartsListComparisonService(private val boms: BomService) {
    /**
     * 권한, 소속, 개정은 BOM 상세와 같은 조회로 판정한다. 개정은 상태와 관계없이 지정한 것만 쓰고 없으면 404다.
     *
     * [expected]는 화면이 보여 준 범위 버전이다. 같은 읽기 시점의 버전과 비교만 하고 범위를 잠그거나 버전을 올리지 않는다.
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun compare(scopeId: String, bomId: String, actor: Actor, expected: Long, input: CadComparisonRequest): PdmItemResponse<CadComparison> {
        val found = boms.get(scopeId, bomId, input.bomRevisionId, actor)
        if (found.scopeVersion != expected) throw PlmException.staleVersion()
        val bom = found.item
        if (bom.usage != BomUsage.EBOM) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "usage", "CAD 부품 목록은 EBOM과만 비교할 수 있습니다.")
        }
        val groups = CadPartsListComparison.compare(CadPartsListComparison.validate(input.rows), bom.lines)
        return PdmItemResponse(found.scopeVersion, CadComparison(bom.id, bom.revision.revisionId, groups))
    }
}

/** 본문이 필요해 POST지만 읽기만 한다. If-Match는 다른 POST처럼 필수다. */
@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/boms/{bomId}/cad-comparison")
class CadPartsListComparisonController(private val service: CadPartsListComparisonService) {
    @PostMapping
    fun compare(
        @PathVariable scopeId: String,
        @PathVariable bomId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: CadComparisonRequest,
    ) = service.compare(scopeId, bomId, actor, expected.value, input)
}
