package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.pdm.testkit.ImportWorkbook
import studio.plm.pdm.testkit.ImportWorkbook.Companion.number
import studio.plm.pdm.testkit.ImportWorkbook.Raw

/** 일괄 등록 양식 읽기. 상한은 작은 값을 넣어 확인하므로 큰 파일을 만들지 않는다. */
class BulkImportXlsxParserTest {
    private val parser = BulkImportXlsxParser()
    private val part = listOf("P-1", "이름", null, "EA")

    private fun rejected(bytes: ByteArray, code: ViolationCode, parser: BulkImportXlsxParser = this.parser) {
        assertThatThrownBy { parser.parse(bytes) }.isInstanceOfSatisfying(PlmException::class.java) {
            assertThat(it.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(it.violations.map { v -> v.code to v.field }).containsExactly(code to "file")
        }
    }

    private fun values(parsed: ParsedImport) = parsed.rows.map { row -> row.number to row.values.mapKeys { it.key.key } }

    @Test
    fun `공유 문자열과 인라인 문자열과 숫자를 읽고 숫자 수량은 유효 숫자 15자리로 정리한다`() {
        listOf(true, false).forEach { shared ->
            val parsed = parser.parse(
                ImportWorkbook(
                    parts = listOf(listOf(" 001 ", "R&D <1>", "가_x000A_나", number("12"))),
                    bom = listOf(
                        listOf("001", "P-1", number("0.30000000000000004"), "EA"),
                        listOf("001", "P-2", number("1.5E-3"), "EA", ""),
                        listOf("001", "P-3", "2.50", "EA", "메모"),
                    ),
                    sharedStrings = shared,
                ).bytes(),
            )

            assertThat(parsed.errors).isEmpty()
            assertThat(values(parsed)).containsExactly(
                2 to mapOf("number" to "001", "name" to "R&D <1>", "description" to "가\n나", "unit" to "12"),
                2 to mapOf("parentNumber" to "001", "childNumber" to "P-1", "quantity" to "0.3", "unit" to "EA"),
                3 to mapOf("parentNumber" to "001", "childNumber" to "P-2", "quantity" to "0.0015", "unit" to "EA"),
                4 to mapOf("parentNumber" to "001", "childNumber" to "P-3", "quantity" to "2.50", "unit" to "EA", "note" to "메모"),
            )
        }
    }

    @Test
    fun `서식이 나뉜 글자는 잇고 후리가나는 뺀다`() {
        val rich = Raw("inlineStr", "<is><r><t>볼</t></r><r><t>트</t></r><rPh sb=\"0\" eb=\"1\"><t>발음</t></rPh></is>")

        assertThat(parser.parse(ImportWorkbook(parts = listOf(listOf("P-1", rich, null, "EA"))).bytes()).rows.single().values[ImportColumn.NAME]).isEqualTo("볼트")
    }

    @Test
    fun `빈 행은 건너뛰고 건너뛴 셀과 행 번호를 지킨다`() {
        val parsed = parser.parse(ImportWorkbook(parts = listOf(emptyList(), listOf("", " ", null, ""), part, emptyList(), part)).bytes())

        assertThat(parsed.rows.map { it.number }).containsExactly(4, 6)
        assertThat(parsed.rows.first().values).doesNotContainKey(ImportColumn.DESCRIPTION)
        assertThat(parsed.errors).isEmpty()
    }

    @Test
    fun `행과 셀의 위치를 생략한 파일도 순서대로 읽는다`() {
        fun cell(value: String) = "<c t=\"inlineStr\"><is><t>$value</t></is></c>"
        val sheet = """<worksheet xmlns="${ImportWorkbook.MAIN}"><sheetData>""" +
            "<row>${ImportWorkbook.PART_HEADER.joinToString("", transform = ::cell)}</row><row>${listOf("P-1", "이름", "설명", "EA").joinToString("", transform = ::cell)}</row>" +
            "</sheetData></worksheet>"

        val row = parser.parse(ImportWorkbook(replace = mapOf("xl/worksheets/sheet1.xml" to sheet)).bytes()).rows.single()

        assertThat(row.number).isEqualTo(2)
        assertThat(row.values.values).containsExactly("P-1", "이름", "설명", "EA")
    }

    @Test
    fun `수식·오류·숫자 품번·지원하지 않는 형식·양식 밖 열은 그 셀의 오류다`() {
        val parsed = parser.parse(
            ImportWorkbook(
                parts = listOf(
                    listOf(number("100"), Raw(null, "<f>A1</f><v>3</v>"), Raw("e", "<v>#N/A</v>"), Raw("b", "<v>1</v>")),
                    part + listOf("밖"),
                ),
                bom = listOf(listOf("A", "B", number("1E400000000"), "EA")),
            ).bytes(),
        )

        assertThat(parsed.errors.map { listOf(it.sheet, it.row, it.column) }).containsExactly(
            listOf("품목", 2, "품번"), listOf("품목", 2, "이름"), listOf("품목", 2, "설명"), listOf("품목", 2, "단위"),
            listOf("품목", 3, null), listOf("BOM", 2, "수량"),
        )
        assertThat(parsed.errors.first().message).contains("텍스트로 입력")
        assertThat(parsed.rows).hasSize(3)
    }

    @Test
    fun `시트 이름과 머리글이 다르거나 두 시트가 모두 비면 거절한다`() {
        rejected(ImportWorkbook(parts = listOf(part), sheetNames = listOf("Sheet1", "BOM")).bytes(), ViolationCode.INVALID_FORMAT)
        rejected(ImportWorkbook(parts = listOf(part), partHeader = listOf("이름*", "품번*", "설명", "단위*")).bytes(), ViolationCode.INVALID_FORMAT)
        rejected(ImportWorkbook(parts = listOf(part), bomHeader = ImportWorkbook.BOM_HEADER.dropLast(1)).bytes(), ViolationCode.INVALID_FORMAT)
        rejected(ImportWorkbook(parts = listOf(part), bomHeader = ImportWorkbook.BOM_HEADER + "추가").bytes(), ViolationCode.INVALID_FORMAT)
        rejected(ImportWorkbook().bytes(), ViolationCode.REQUIRED)
    }

    @Test
    fun `엑셀이 아니거나 잘린 파일과 깨진 XML은 거절한다`() {
        val good = ImportWorkbook(parts = listOf(part)).bytes()
        rejected(ByteArray(0), ViolationCode.INVALID_FORMAT)
        rejected("품번,이름".toByteArray(), ViolationCode.INVALID_FORMAT)
        rejected(good.copyOf(good.size / 3), ViolationCode.INVALID_FORMAT)
        rejected(ImportWorkbook(parts = listOf(part), replace = mapOf("xl/worksheets/sheet2.xml" to "<worksheet>")).bytes(), ViolationCode.INVALID_FORMAT)
    }

    @Test
    fun `DOCTYPE과 엔티티 선언을 거절한다`() {
        val sheet = """<!DOCTYPE worksheet [<!ENTITY n "P-1">]><worksheet xmlns="${ImportWorkbook.MAIN}"><sheetData/></worksheet>"""

        rejected(ImportWorkbook(parts = listOf(part), replace = mapOf("xl/worksheets/sheet1.xml" to sheet)).bytes(), ViolationCode.INVALID_FORMAT)
    }

    @Test
    fun `실제로 풀린 바이트 합계와 항목 수의 경계를 지킨다`() {
        listOf(true, false).forEach { stored ->
            // 읽지 않는 항목도 합계에 들어간다.
            val bytes = ImportWorkbook(parts = listOf(part), replace = mapOf("xl/media/a.bin" to "0".repeat(4000)), stored = stored).bytes()
            val total = java.util.zip.ZipInputStream(bytes.inputStream()).use { zip -> generateSequence { zip.nextEntry }.sumOf { zip.readBytes().size } }.toLong()
            val limit = maxOf(total, bytes.size.toLong())

            assertThat(BulkImportXlsxParser(ImportLimits(bytes = limit, entries = 6)).parse(bytes).rows).hasSize(1)
            rejected(bytes, ViolationCode.FILE_TOO_LARGE, BulkImportXlsxParser(ImportLimits(bytes = total - 1)))
            rejected(bytes, ViolationCode.OUT_OF_RANGE, BulkImportXlsxParser(ImportLimits(entries = 5)))
        }
    }

    @Test
    fun `두 시트를 합쳐 2000행까지 읽고 2001행은 거절한다`() {
        val parts = List(1500) { listOf("P-$it", "이름", null, "EA") }
        fun lines(size: Int) = List(size) { listOf("P-0", "P-${it + 1}", number("1"), "EA") }

        assertThat(parser.parse(ImportWorkbook(parts, lines(500)).bytes()).rows).hasSize(2000)
        rejected(ImportWorkbook(parts, lines(501)).bytes(), ViolationCode.OUT_OF_RANGE)
    }

    @Test
    fun `내려받은 양식은 빈 양식으로 읽히고 품번 열은 텍스트 서식이다`() {
        val template = BulkImportTemplateWriter.write()
        rejected(template, ViolationCode.REQUIRED)
        assertThat(BulkImportTemplateWriter.write()).isEqualTo(template)

        val entries = java.util.zip.ZipInputStream(template.inputStream()).use { zip ->
            generateSequence { zip.nextEntry }.associate { it.name to zip.readBytes().decodeToString() }
        }
        val sheet = entries.getValue("xl/worksheets/sheet1.xml")
        assertThat(sheet).contains("""<col min="1" max="1" width="20" style="1" customWidth="1"/>""")
        assertThat(entries.getValue("xl/styles.xml")).contains("""numFmtId="49"""")
        // 양식에 한 행을 채우면 그대로 읽힌다.
        val filled = entries + ("xl/worksheets/sheet1.xml" to sheet.replace(
            "</row></sheetData>",
            """</row><row r="2"><c r="A2" s="1" t="inlineStr"><is><t>001</t></is></c></row></sheetData>""",
        ))
        assertThat(parser.parse(ImportWorkbook(replace = filled).bytes()).rows.single().values).isEqualTo(mapOf(ImportColumn.NUMBER to "001"))
    }
}
