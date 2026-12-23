package studio.plm.pdm.bom

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.catchThrowableOfType
import org.junit.jupiter.api.Test
import org.w3c.dom.Element
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import java.io.ByteArrayInputStream
import java.util.TimeZone
import java.util.zip.ZipInputStream
import javax.xml.parsers.DocumentBuilderFactory

class BomXlsxWriterTest {
    private fun row(
        name: String = "품목",
        note: String = "",
        quantity: String = "1",
        total: String = "1",
    ) = BomExportRow(1, "ROOT", 10, "P-1", name, "A.1", quantity, total, "EA", note, false)

    private fun unzip(bytes: ByteArray): Map<String, ByteArray> = ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
        generateSequence { zip.nextEntry }.associate { it.name to zip.readBytes() }
    }

    private fun xml(bytes: ByteArray): Element = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        .newDocumentBuilder().parse(ByteArrayInputStream(bytes)).documentElement

    private fun Element.all(tag: String): List<Element> =
        getElementsByTagNameNS("*", tag).let { list -> (0 until list.length).map { list.item(it) as Element } }

    private fun sheet(bytes: ByteArray) = xml(unzip(bytes).getValue("xl/worksheets/sheet1.xml"))

    /** 셀 참조별 원문. Excel처럼 `_xHHHH_`를 되돌린다. */
    private fun cells(bytes: ByteArray): Map<String, String> = sheet(bytes).all("c").associate { cell ->
        cell.getAttribute("r") to Regex("_x([0-9A-Fa-f]{4})_").replace(cell.all("t").single().textContent) {
            it.groupValues[1].toInt(16).toChar().toString()
        }
    }

    @Test
    fun `BOM-16 시트 하나짜리 XLSX의 모든 부품이 올바른 XML이고 외부 관계와 수식이 없다`() {
        val parts = unzip(BomXlsxWriter.write(listOf(row())))
        assertThat(parts.keys).containsExactly(
            "[Content_Types].xml",
            "_rels/.rels",
            "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels",
            "xl/worksheets/sheet1.xml",
        )
        parts.values.forEach { xml(it) }
        assertThat(xml(parts.getValue("xl/workbook.xml")).all("sheet")).hasSize(1)
        assertThat(parts.values.joinToString("") { it.toString(Charsets.UTF_8) }).doesNotContain("TargetMode", "External")
        val sheet = xml(parts.getValue("xl/worksheets/sheet1.xml"))
        assertThat(sheet.all("f")).isEmpty()
        assertThat(sheet.all("c")).allSatisfy { assertThat(it.getAttribute("t")).isEqualTo("inlineStr") }
        assertThat(sheet.all("row").map { it.getAttribute("r") }).containsExactly("1", "2")
        assertThat(cells(BomXlsxWriter.write(listOf(row())))).containsEntry("A1", "레벨").containsEntry("K1", "하위 BOM")
            .containsEntry("A2", "1").containsEntry("C2", "10").containsEntry("K2", "N").doesNotContainKey("J2")
    }

    @Test
    fun `BOM-16 수식 모양 문자열과 XML 특수 문자, 넣을 수 없는 문자, 이스케이프 모양을 글자 그대로 둔다`() {
        val values = listOf(
            "=1+1",
            "+SUM(A1:A2)",
            "-2",
            "@cmd",
            "=HYPERLINK(\"http://example.invalid\",\"x\")",
            "<a & b> \"c\" 'd' ]]>",
            "  앞뒤 공백  ",
            "줄\n바꿈\t탭\r\n끝",
            "\u0000\u0001\u001F\uFFFE\uFFFF",
            "짝 없는 \uD800 서로게이트 \uDC00",
            "이모지 😀",
            "_x0041_",
            "_x0041_x0042_",
            "_x005F_",
            "_x0041\u0001",
            "_x0041\r",
            "_x0041\uD800",
            "_x0041😀",
            "_xZZZZ_ _x41_ _X0041_",
        )
        val cells = cells(BomXlsxWriter.write(values.map { row(name = it, note = it) }))
        values.forEachIndexed { index, value ->
            assertThat(cells["E${index + 2}"]).describedAs("name %s", index).isEqualTo(value)
            assertThat(cells["J${index + 2}"]).describedAs("note %s", index).isEqualTo(value)
        }
        assertThat(BomXlsxWriter.escape("_x0041_")).isEqualTo("_x005F_x0041_")
        assertThat(BomXlsxWriter.escape("\u0001")).isEqualTo("_x0001_")
        assertThat(BomXlsxWriter.escape("_x41_")).isEqualTo("_x41_")
    }

    @Test
    fun `BOM-16 긴 10진 수량을 반올림하거나 지수로 바꾸지 않는다`() {
        val quantity = "123456789012.123456"
        val total = "15241578753238.669120562231055936"
        val cells = cells(BomXlsxWriter.write(listOf(row(quantity = quantity, total = total), row(quantity = "0.000001", total = "0.000000000001"))))
        assertThat(cells).containsEntry("G2", quantity).containsEntry("H2", total)
            .containsEntry("G3", "0.000001").containsEntry("H3", "0.000000000001")
    }

    @Test
    fun `BOM-15 행과 셀 길이의 상한까지는 쓰고 넘으면 400 OUT_OF_RANGE`() {
        assertThat(BomXlsxWriter.MAX_ROWS).isEqualTo(5001)
        assertThat(sheet(BomXlsxWriter.write(List(BomXlsxWriter.MAX_ROWS) { row() })).all("row")).hasSize(5002)
        assertThat(cells(BomXlsxWriter.write(listOf(row(name = "가".repeat(32767)))))["E2"]).hasSize(32767)

        listOf(
            List(BomXlsxWriter.MAX_ROWS + 1) { row() },
            listOf(row(name = "a".repeat(32768))),
            listOf(row(total = "1".repeat(32768))),
        ).forEach { rows ->
            val error = catchThrowableOfType(PlmException::class.java) { BomXlsxWriter.write(rows) }
            assertThat(error.code).isEqualTo(ErrorCode.INVALID_INPUT)
            assertThat(error.violations.map { it.code to it.field }).containsExactly(ViolationCode.OUT_OF_RANGE to "export")
        }
    }

    @Test
    fun `BOM-16 같은 입력은 실행 시각과 시간대가 달라도 같은 바이트`() {
        val rows = listOf(row(), row(note = "비고"))
        val original = TimeZone.getDefault()
        val outputs = try {
            listOf("UTC", "Asia/Seoul", "America/Anchorage").map {
                TimeZone.setDefault(TimeZone.getTimeZone(it))
                BomXlsxWriter.write(rows)
            }
        } finally {
            TimeZone.setDefault(original)
        }
        assertThat(outputs[1]).isEqualTo(outputs[0])
        assertThat(outputs[2]).isEqualTo(outputs[0])
        ZipInputStream(ByteArrayInputStream(outputs[0])).use { zip ->
            generateSequence { zip.nextEntry }.forEach { assertThat(it.timeLocal.toString()).isEqualTo("2000-01-01T00:00") }
        }
    }
}
