package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Assertions.assertTimeoutPreemptively
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.function.ThrowingSupplier
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.pdm.testkit.ImportWorkbook
import studio.plm.pdm.testkit.ImportWorkbook.Companion.number
import studio.plm.pdm.testkit.ImportWorkbook.Raw
import java.time.Duration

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
    fun `날짜나 시간 서식의 숫자는 일련번호로 읽지 않고 그 셀의 오류다`() {
        // 서식 번호 → 사용자 지정 서식. 1/2을 입력하면 엑셀이 날짜 서식과 일련번호 46024로 저장한다.
        val dates = mapOf(
            14 to null, 22 to null, 31 to null, 46 to null, 164 to "yyyy\\-mm\\-dd", 165 to "[h]", 166 to "[$-412]AM/PM h:mm", 167 to "m&quot;월&quot; d&quot;일&quot;",
            168 to "aaaa", 169 to "ggge&quot;년&quot;",
        )
        val numbers = mapOf(
            0 to null, 2 to null, 9 to null, 11 to null, 49 to null, 170 to "0.00&quot; days&quot;", 171 to "[Red]#,##0.00_);\\(#,##0\\)", 172 to "0.0E+00", 173 to "General\\d",
            174 to "0.00&quot; [h]&quot;", 175 to "0 kg", 176 to "0&quot;d", 177 to "0[d",
        )
        val formats = (dates + numbers).toList()
        val styles = """<styleSheet xmlns="${ImportWorkbook.MAIN}"><numFmts>""" +
            formats.joinToString("") { (id, code) -> code?.let { """<numFmt numFmtId="$id" formatCode="$it"/>""" }.orEmpty() } +
            // 셀이 쓰지 않는 서식 목록이 셀 서식의 순번을 밀거나 뜻을 바꾸지 않는다.
            """</numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>""" + formats.joinToString("") { (id) -> """<xf numFmtId="$id"/>""" } +
            """</cellXfs><dxfs><dxf><numFmt numFmtId="2" formatCode="yyyy"/></dxf></dxfs></styleSheet>"""
        val lines = formats.indices.map { listOf("A", "B-$it", number("46024", style = it), "EA") }

        val parsed = parser.parse(ImportWorkbook(parts = listOf(listOf("P-1", number("46024", style = 0), null, "EA")), bom = lines, styles = styles).bytes())

        assertThat(parsed.errors.map { listOf(it.sheet, it.row, it.column, it.code) })
            .containsExactlyElementsOf(listOf(listOf("품목", 2, "이름", "INVALID_FORMAT")) + dates.keys.indices.map { listOf("BOM", it + 2, "수량", "INVALID_FORMAT") })
        assertThat(parsed.errors).allSatisfy { assertThat(it.message).contains("날짜나 시간") }
        assertThat(parsed.rowsOf(ImportSheet.BOM).drop(dates.size).map { it.values[ImportColumn.QUANTITY] }).hasSize(numbers.size).containsOnly("46024")
    }

    @Test
    fun `닫히지 않은 괄호로 채운 긴 서식도 곧바로 읽는다`() {
        val styles = """<styleSheet xmlns="${ImportWorkbook.MAIN}"><numFmts><numFmt numFmtId="164" formatCode="${"[".repeat(1_000_000)}"/></numFmts></styleSheet>"""
        val bytes = ImportWorkbook(parts = listOf(part), styles = styles).bytes()

        val parsed = assertTimeoutPreemptively(Duration.ofSeconds(10), ThrowingSupplier { parser.parse(bytes) })

        assertThat(parsed.errors).isEmpty()
    }

    @Test
    fun `긴 폴더 아래의 많은 연결도 쓰는 것만 풀어 곧바로 읽는다`() {
        val folder = "a/".repeat(30_000)
        val relType = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        val packageRel = "http://schemas.openxmlformats.org/package/2006/relationships"
        val sheets = listOf("품목", "BOM").withIndex().joinToString("") { (i, name) -> """<sheet name="$name" sheetId="${i + 1}" r:id="s${i + 1}"/>""" }
        val used = (1..2).joinToString("") { """<Relationship Id="s$it" Type="$relType/worksheet" Target="/xl/worksheets/sheet$it.xml"/>""" }
        val bytes = ImportWorkbook(
            parts = listOf(part),
            replace = mapOf(
                "_rels/.rels" to """<Relationships xmlns="$packageRel"><Relationship Id="r1" Type="$relType/officeDocument" Target="${folder}w.xml"/></Relationships>""",
                "${folder}w.xml" to """<workbook xmlns="${ImportWorkbook.MAIN}" xmlns:r="$relType"><sheets>$sheets</sheets></workbook>""",
                "${folder}_rels/w.xml.rels" to
                    """<Relationships xmlns="$packageRel">$used${(1..20_000).joinToString("") { """<Relationship Id="x$it" Target="b"/>""" }}</Relationships>""",
            ),
        ).bytes()

        val parsed = assertTimeoutPreemptively(Duration.ofSeconds(10), ThrowingSupplier { parser.parse(bytes) })

        assertThat(parsed.rows).hasSize(1)
    }

    @Test
    fun `공유 문자열이 겹쳐 있으면 거절하고 긴 공백을 가리키는 빈 행은 곧바로 건너뛴다`() {
        fun shared(items: String, rows: String) = ImportWorkbook(
            parts = listOf(part), sharedStrings = true,
            replace = mapOf(
                "xl/sharedStrings.xml" to """<sst xmlns="${ImportWorkbook.MAIN}">$items</sst>""",
                "xl/worksheets/sheet1.xml" to """<worksheet xmlns="${ImportWorkbook.MAIN}"><sheetData><row r="1">""" +
                    ImportWorkbook.PART_HEADER.joinToString("") { """<c t="inlineStr"><is><t>$it</t></is></c>""" } + "</row>$rows</sheetData></worksheet>",
                "xl/worksheets/sheet2.xml" to """<worksheet xmlns="${ImportWorkbook.MAIN}"><sheetData><row r="1">""" +
                    ImportWorkbook.BOM_HEADER.joinToString("") { """<c t="inlineStr"><is><t>$it</t></is></c>""" } + "</row></sheetData></worksheet>",
            ),
        ).bytes()
        val cell = """<c t="s"><v>0</v></c>"""

        // 겹친 만큼 같은 글자를 되풀이해 담으면 몇 KB로도 메모리를 다 쓴다.
        rejected(shared("<si>".repeat(3) + "<t>가</t>" + "</si>".repeat(3), "<row>$cell</row>"), ViolationCode.INVALID_FORMAT)

        val blank = shared("<si><t xml:space=\"preserve\">${" ".repeat(32_767)}</t></si>", "<row>${cell.repeat(4)}</row>".repeat(100_000))
        assertTimeoutPreemptively(Duration.ofSeconds(10)) { rejected(blank, ViolationCode.REQUIRED) }
    }

    @Test
    fun `서식 파일이 없거나 서식 순번이 목록 밖이면 숫자로 읽는다`() {
        val line = listOf("A", "B", number("2", style = 7), "EA")
        val styles = """<styleSheet xmlns="${ImportWorkbook.MAIN}"><cellXfs><xf numFmtId="14"/></cellXfs></styleSheet>"""

        listOf(null, styles).forEach {
            val parsed = parser.parse(ImportWorkbook(bom = listOf(line), styles = it).bytes())
            assertThat(parsed.errors).isEmpty()
            assertThat(parsed.rows.single().values[ImportColumn.QUANTITY]).isEqualTo("2")
        }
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

    /** 서식마다 수량 46024인 BOM 행을 하나씩 만들어 읽는다. */
    private fun parseQuantities(formats: List<String>): ParsedImport {
        fun attribute(code: String) = code.replace("&", "&amp;").replace("\"", "&quot;").replace("<", "&lt;").replace(">", "&gt;")
        val styles = """<styleSheet xmlns="${ImportWorkbook.MAIN}"><numFmts>""" +
            formats.withIndex().joinToString("") { (i, code) -> """<numFmt numFmtId="${164 + i}" formatCode="${attribute(code)}"/>""" } +
            "</numFmts><cellXfs>" + formats.indices.joinToString("") { """<xf numFmtId="${164 + it}"/>""" } + "</cellXfs></styleSheet>"
        return parser.parse(ImportWorkbook(bom = formats.indices.map { listOf("A", "B-$it", number("46024", style = it), "EA") }, styles = styles).bytes())
    }

    @Test
    fun `짧은 연도 서식의 숫자도 그 셀의 날짜 오류다`() {
        val dates = listOf(
            "[$-411]ge\"年\"", "ge", "GE", "e", "E", "ee", "[$-411]e\"年\"", "[$-411]ee\"年\"", "[$-411]\"令和\"e\"年\"", "[Red][$-411]ge", "ge\\.",
            // 구역마다 따로 본다. 따옴표와 이스케이프 안의 숫자 자리와 구역 구분은 세지 않는다.
            "ge;@", "0;ge", "ge;0", "\"0;\"e", "\\0e", "_0e", "e\"0",
        )

        val parsed = parseQuantities(dates)

        assertThat(parsed.errors.map { listOf(it.sheet, it.row, it.column, it.code) }).containsExactlyElementsOf(dates.indices.map { listOf("BOM", it + 2, "수량", "INVALID_FORMAT") })
        assertThat(parsed.errors).allSatisfy { assertThat(it.message).contains("날짜나 시간") }
    }

    @Test
    fun `지수와 글자로 쓴 e는 짧은 연도로 보지 않는다`() {
        val numbers = listOf(
            "General", "GENERAL", "0.0E+00", "0.00E-00", "##0.0e+0", "0.0E+00;[Red]\\-0.0E+00", "0.00", "#,##0 kg", "0 EA", "EA 0", "#,##0 pce", "?? EA", "General EA", "@ EA",
            "0\"e\"", "\"ge\"0", "\"e\"", "\\e0", "\\g\\e", "_e0", "*e0", "[Green]0", "[$-411]0", "[\$EUR]0", "[e]0", "0\"e", "0[e",
        )

        val parsed = parseQuantities(numbers)

        assertThat(parsed.errors).isEmpty()
        assertThat(parsed.rowsOf(ImportSheet.BOM).map { it.values[ImportColumn.QUANTITY] }).hasSize(numbers.size).containsOnly("46024")
    }

    @Test
    fun `e로 채운 긴 서식도 곧바로 읽고 숫자 자리가 있는지로 나눈다`() {
        val long = "e".repeat(1_000_000)

        val parsed = assertTimeoutPreemptively(Duration.ofSeconds(10), ThrowingSupplier { parseQuantities(listOf(long, long + "0", "0;".repeat(500_000))) })

        assertThat(parsed.errors.map { it.row }).containsExactly(2)
        assertThat(parsed.rows.map { it.number }).containsExactly(2, 3, 4)
    }

    @Test
    fun `연호 기호 g만 있는 서식의 숫자도 그 셀의 날짜 오류다`() {
        val dates = listOf(
            "[$-411]g\"期\"", "g", "G", "[$-411]g", "[Red][$-411]g", "g\\.", "g\"0",
            // 이미 거절하던 긴 연호 표기도 그대로 거절한다.
            "gg", "ggg", "[$-411]gg\"期\"", "[$-411]ggg\"期\"",
            // 구역마다 따로 본다. 따옴표와 이스케이프 안의 숫자 자리와 구역 구분은 세지 않는다.
            "g;@", "0;g", "g;0", "General;g", "\"0;\"g", "\\0g", "_0g", "*0g",
        )

        val parsed = parseQuantities(dates)

        assertThat(parsed.errors.map { listOf(it.sheet, it.row, it.column, it.code) }).containsExactlyElementsOf(dates.indices.map { listOf("BOM", it + 2, "수량", "INVALID_FORMAT") })
        assertThat(parsed.errors).allSatisfy { assertThat(it.message).contains("날짜나 시간") }
    }

    @Test
    fun `단위와 글자로 쓴 g는 연호로 보지 않는다`() {
        val numbers = listOf(
            "0.0 g", "0 G", "#,##0 kg", "?? g", "g 0", "@ g", "General g", "gEnErAl kg", "0.0E+00 g", "0 g;[Red]\\-0 g", "[Green][$-411]0 g",
            "0\"g\"", "\"g\"", "\"g期\"0", "[$-411]\"g期\"0", "\"gg\"0", "\\g", "\\g0", "_g0", "*g0", "[g]0", "0\"g", "0[g",
        )

        val parsed = parseQuantities(numbers)

        assertThat(parsed.errors).isEmpty()
        assertThat(parsed.rowsOf(ImportSheet.BOM).map { it.values[ImportColumn.QUANTITY] }).hasSize(numbers.size).containsOnly("46024")
    }

    @Test
    fun `떨어진 g를 되풀이한 긴 서식도 곧바로 읽고 숫자 자리가 있는지로 나눈다`() {
        val long = "g ".repeat(500_000)

        val parsed = assertTimeoutPreemptively(Duration.ofSeconds(10), ThrowingSupplier { parseQuantities(listOf(long, long + "0", "0 g;".repeat(250_000))) })

        assertThat(parsed.errors.map { it.row }).containsExactly(2)
        assertThat(parsed.rows.map { it.number }).containsExactly(2, 3, 4)
    }
}
