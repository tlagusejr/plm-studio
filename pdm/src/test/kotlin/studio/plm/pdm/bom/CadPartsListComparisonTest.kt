package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.pdm.api.BomLineView
import studio.plm.pdm.api.CadComparisonCadRow
import studio.plm.pdm.api.CadComparisonEbomLine
import studio.plm.pdm.api.CadComparisonGroup
import studio.plm.pdm.api.CadComparisonRowInput
import studio.plm.pdm.api.CadComparisonStatus
import studio.plm.pdm.api.PdmNumbers
import java.util.Locale

/** CAD 부품 목록 비교의 순수 규칙. */
class CadPartsListComparisonTest {
    private fun cad(rowNumber: Int, partNumber: String, quantity: String = "1", unit: String? = "EA") =
        CadComparisonRowInput(rowNumber, partNumber, quantity, unit)

    private fun line(key: String, partNumber: String, quantity: String = "1", unit: String = "EA", sortNo: Int = 1) = BomLineView(
        lineKey = key,
        sortNo = sortNo,
        childPartId = "part-$partNumber",
        childPartNumber = partNumber,
        childPartName = partNumber,
        childPartRevisionId = "revision-$partNumber",
        childPartRevisionLabel = "A",
        childPartIteration = 1,
        childBomId = null,
        childBomRevisionId = null,
        childBomUsage = null,
        quantity = quantity,
        unit = unit,
        note = null,
    )

    private fun cadRow(rowNumber: Int, quantity: String, unit: String?, partNumber: String = "P") =
        CadComparisonCadRow(rowNumber, partNumber, quantity, unit)

    private fun ebomLine(key: String, quantity: String, sortNo: Int = 1, partNumber: String = "P") = CadComparisonEbomLine(
        lineKey = key,
        sortNo = sortNo,
        partNumber = partNumber,
        childPartRevisionId = "revision-$partNumber",
        childPartRevisionLabel = "A",
        childPartIteration = 1,
        quantity = quantity,
        unit = "EA",
        note = null,
    )

    private fun compare(cad: List<CadComparisonRowInput>, ebom: List<BomLineView>): List<CadComparisonGroup> =
        CadPartsListComparison.compare(CadPartsListComparison.validate(cad), ebom)

    private fun statusOf(row: CadComparisonRowInput, line: BomLineView) = compare(listOf(row), listOf(line)).single().status

    private fun assertRejected(rows: List<CadComparisonRowInput?>, code: ViolationCode, field: String, message: String = "") {
        assertThatThrownBy { CadPartsListComparison.validate(rows) }.isInstanceOfSatisfying(PlmException::class.java) { e ->
            assertThat(e.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(e.violations.map { it.code to it.field }).containsExactly(code to field)
            assertThat(e.violations.single().message).contains(message)
        }
    }

    @Test
    fun `수량은 뒤따르는 0을 무시하고 자릿수를 잃지 않고 비교한다`() {
        assertThat(statusOf(cad(1, "P", "1.500000000"), line("a", "P", "1.5"))).isEqualTo(CadComparisonStatus.MATCH)
        assertThat(statusOf(cad(1, "P", "0010"), line("a", "P", "10"))).isEqualTo(CadComparisonStatus.MATCH)
        assertThat(statusOf(cad(1, "P", "1.500000001"), line("a", "P", "1.5"))).isEqualTo(CadComparisonStatus.QUANTITY_DIFFERENCE)
        // double로는 같은 값이 되는 차이다.
        assertThat(statusOf(cad(1, "P", "123456789012.123457"), line("a", "P", "123456789012.123456")))
            .isEqualTo(CadComparisonStatus.QUANTITY_DIFFERENCE)
        assertThat(statusOf(cad(1, "P", "999999999999999999.999999999"), line("a", "P", "1"))).isEqualTo(CadComparisonStatus.QUANTITY_DIFFERENCE)
    }

    @Test
    fun `단위가 다르면 수량보다 먼저 알리고 대소문자와 앞뒤 공백은 무시하며 환산하지 않는다`() {
        assertThat(statusOf(cad(1, "P", "2", "m"), line("a", "P", "1", "EA"))).isEqualTo(CadComparisonStatus.UNIT_DIFFERENCE)
        assertThat(statusOf(cad(1, "P", "1000", "mm"), line("a", "P", "1", "m"))).isEqualTo(CadComparisonStatus.UNIT_DIFFERENCE)
        assertThat(statusOf(cad(1, "P", "1", " ea "), line("a", "P", "1", "EA"))).isEqualTo(CadComparisonStatus.MATCH)
    }

    @Test
    fun `CAD 단위가 없거나 비어 있으면 수량만 비교하고 단위를 null로 돌려준다`() {
        listOf(null, "", "  ").forEach { unit ->
            val same = compare(listOf(cad(1, "P", "1", unit)), listOf(line("a", "P"))).single()
            assertThat(same.status).isEqualTo(CadComparisonStatus.MATCH)
            assertThat(same.cad.single().unit).isNull()
            assertThat(statusOf(cad(1, "P", "2", unit), line("a", "P"))).isEqualTo(CadComparisonStatus.QUANTITY_DIFFERENCE)
        }
    }

    @Test
    fun `품번은 PLM 품번처럼 공백을 떼고 대문자로 맞추되 앞자리 0은 구분하며 결과는 품번 순이다`() {
        val groups = compare(
            listOf(cad(4, " p-1 "), cad(3, "0012"), cad(2, "12")),
            listOf(line("b", "P-1"), line("a", "0012", sortNo = 2), line("c", "Z")),
        )

        assertThat(groups.map { it.partNumber to it.status }).containsExactly(
            "0012" to CadComparisonStatus.MATCH,
            "12" to CadComparisonStatus.CAD_ONLY,
            "P-1" to CadComparisonStatus.MATCH,
            "Z" to CadComparisonStatus.EBOM_ONLY,
        )
        assertThat(groups[2].cad).containsExactly(cadRow(4, "1", "EA", " p-1 "))
    }

    @Test
    fun `대문자로 맞춰 겹친 품번은 합치거나 나누지 않고 원문을 지닌 DUPLICATE 한 묶음이다`() {
        val group = compare(listOf(cad(5, "p-1", "1"), cad(4, "P-1", "1")), listOf(line("a", "P-1", "2"))).single()

        assertThat(group.partNumber to group.status).isEqualTo("P-1" to CadComparisonStatus.DUPLICATE)
        assertThat(group.cad.map { it.rowNumber to it.partNumber }).containsExactly(4 to "P-1", 5 to "p-1")
        assertThat(group.cad.map { it.quantity }).containsExactly("1", "1")
        assertThat(group.ebom.single().quantity).isEqualTo("2")
    }

    @Test
    fun `기본 로캘과 무관하게 대문자로 맞추고 전각 문자나 구분 기호는 바꾸지 않는다`() {
        assertThat(PdmNumbers.canonical(" 00a b/c ")).isEqualTo("00A B/C")
        val before = Locale.getDefault()
        try {
            Locale.setDefault(Locale.forLanguageTag("tr-TR"))
            assertThat(statusOf(cad(1, "pin-i"), line("a", "PIN-I"))).isEqualTo(CadComparisonStatus.MATCH)
        } finally {
            Locale.setDefault(before)
        }
        assertThat(compare(listOf(cad(1, "Ｐ-1"), cad(2, "P_1"), cad(3, "P 1")), listOf(line("a", "P-1"))).map { it.status })
            .hasSize(4).doesNotContain(CadComparisonStatus.MATCH, CadComparisonStatus.DUPLICATE)
    }

    @Test
    fun `순서와 수량과 단위가 같은 라인도 키와 고정한 품목 개정과 비고로 구분한다`() {
        val first = line("a", "P").copy(childPartRevisionId = "r1", childPartIteration = 1, note = "왼쪽")
        val second = line("b", "P").copy(childPartRevisionId = "r2", childPartRevisionLabel = "B", childPartIteration = 3)

        assertThat(compare(listOf(cad(1, "P")), listOf(second, first)).single().ebom).containsExactly(
            ebomLine("a", "1").copy(childPartRevisionId = "r1", note = "왼쪽"),
            ebomLine("b", "1").copy(childPartRevisionId = "r2", childPartRevisionLabel = "B", childPartIteration = 3),
        )
    }

    @Test
    fun `어느 쪽이든 반복된 품번은 합이 같아도 DUPLICATE 한 묶음이며 모든 행의 원문을 순서대로 준다`() {
        val ebomRepeated = compare(listOf(cad(1, "P", "5")), listOf(line("z", "P", "2", sortNo = 1), line("a", "P", "3", sortNo = 2)))
        val cadRepeated = compare(listOf(cad(9, "P", "2.0", "ea"), cad(3, " P", "3", null)), listOf(line("a", "P", "5")))
        val cadOnly = compare(listOf(cad(1, "P"), cad(2, "P")), emptyList())
        val ebomOnly = compare(listOf(cad(1, "Q")), listOf(line("b", "P"), line("a", "P")))

        assertThat(ebomRepeated).containsExactly(
            CadComparisonGroup(
                "P", CadComparisonStatus.DUPLICATE, listOf(cadRow(1, "5", "EA")),
                listOf(ebomLine("z", "2"), ebomLine("a", "3", sortNo = 2)),
            ),
        )
        assertThat(cadRepeated).containsExactly(
            CadComparisonGroup(
                "P", CadComparisonStatus.DUPLICATE, listOf(cadRow(3, "3", null, " P"), cadRow(9, "2.0", "ea")),
                listOf(ebomLine("a", "5")),
            ),
        )
        assertThat(cadOnly.single().status).isEqualTo(CadComparisonStatus.DUPLICATE)
        assertThat(ebomOnly.first().status).isEqualTo(CadComparisonStatus.DUPLICATE)
        assertThat(ebomOnly.first().ebom.map { it.lineKey }).containsExactly("a", "b")
    }

    @Test
    fun `라인이 없는 BOM은 모든 품번이 CAD_ONLY다`() {
        val groups = compare(listOf(cad(1, "B"), cad(2, "A")), emptyList())

        assertThat(groups.map { it.partNumber to it.status })
            .containsExactly("A" to CadComparisonStatus.CAD_ONLY, "B" to CadComparisonStatus.CAD_ONLY)
        assertThat(groups.flatMap { it.ebom }).isEmpty()
    }

    @Test
    fun `행 수는 1개부터 2000개까지다`() {
        assertRejected(emptyList(), ViolationCode.REQUIRED, "rows")
        assertThat(CadPartsListComparison.validate(List(2000) { cad(it + 1, "P$it") })).hasSize(2000)
        assertRejected(List(2001) { cad(it + 1, "P$it") }, ViolationCode.OUT_OF_RANGE, "rows")
    }

    @Test
    fun `행 번호는 유일한 양수이고 null 행은 거절한다`() {
        assertRejected(listOf(cad(0, "P")), ViolationCode.OUT_OF_RANGE, "rows[0].rowNumber")
        assertRejected(listOf(cad(1, "P"), cad(-1, "Q")), ViolationCode.OUT_OF_RANGE, "rows[1].rowNumber")
        assertRejected(listOf(cad(7, "P"), cad(7, "Q")), ViolationCode.DUPLICATE_VALUE, "rows[1].rowNumber", "7행")
        assertRejected(listOf(cad(1, "P"), null), ViolationCode.REQUIRED, "rows[1]")
    }

    @Test
    fun `품번과 단위의 길이는 앞뒤 공백을 떼고 센다`() {
        assertThat(CadPartsListComparison.validate(listOf(cad(1, " ${"P".repeat(128)} ", unit = " ${"u".repeat(32)} ")))).hasSize(1)
        assertRejected(listOf(cad(4, "  ")), ViolationCode.REQUIRED, "rows[0].partNumber", "4행")
        assertRejected(listOf(cad(4, "P".repeat(129))), ViolationCode.OUT_OF_RANGE, "rows[0].partNumber", "4행")
        assertRejected(listOf(cad(4, "P", unit = "u".repeat(33))), ViolationCode.OUT_OF_RANGE, "rows[0].unit", "4행")
    }

    @Test
    fun `수량은 부호와 지수와 구분 기호가 없는 양수 10진수만 받는다`() {
        listOf(
            "", " ", "-1", "+1", "1e3", "1,000", "1,5", ".5", "1.", "1 ", "0x10", "NaN", "1\n", "１",
            "1".repeat(19), "1.${"1".repeat(10)}",
        ).forEach { assertRejected(listOf(cad(12, "P", it)), ViolationCode.INVALID_FORMAT, "rows[0].quantity", "12행") }
        listOf("0", "0.000000000").forEach { assertRejected(listOf(cad(12, "P", it)), ViolationCode.OUT_OF_RANGE, "rows[0].quantity", "12행") }
        assertThat(CadPartsListComparison.validate(listOf(cad(1, "P", "${"9".repeat(18)}.${"9".repeat(9)}")))).hasSize(1)
    }
}
