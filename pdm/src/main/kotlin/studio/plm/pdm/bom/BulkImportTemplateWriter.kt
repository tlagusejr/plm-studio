package studio.plm.pdm.bom

import java.io.ByteArrayOutputStream
import java.time.LocalDateTime
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * 머리글만 있는 일괄 등록 양식을 JDK의 ZIP만으로 만든다. 같은 바이트가 나오도록 ZIP 시각을 고정한다.
 *
 * 수량을 뺀 모든 열은 텍스트 서식이다. 품번의 앞자리 0과 날짜처럼 보이는 값이 바뀌지 않는다.
 */
internal object BulkImportTemplateWriter {
    const val FILE_NAME = "pdm-import-template.xlsx"
    private val FIXED_TIME = LocalDateTime.of(2000, 1, 1, 0, 0)
    private const val DECLARATION = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"""
    private const val MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    private const val REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    private const val PACKAGE_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
    private const val SHEET_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml"
    private const val TEXT_STYLE = 1
    private const val HEADER_STYLE = 2

    fun write(): ByteArray {
        val bytes = ByteArrayOutputStream()
        ZipOutputStream(bytes).use { zip ->
            parts().forEach { (name, xml) ->
                zip.putNextEntry(ZipEntry(name).apply { timeLocal = FIXED_TIME })
                zip.write((DECLARATION + xml).toByteArray(Charsets.UTF_8))
                zip.closeEntry()
            }
        }
        return bytes.toByteArray()
    }

    private fun parts(): List<Pair<String, String>> {
        val sheets = ImportSheet.entries.mapIndexed { index, sheet -> index + 1 to sheet }
        return listOf(
            "[Content_Types].xml" to """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">""" +
                """<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>""" +
                """<Default Extension="xml" ContentType="application/xml"/>""" +
                """<Override PartName="/xl/workbook.xml" ContentType="$SHEET_TYPE.sheet.main+xml"/>""" +
                """<Override PartName="/xl/styles.xml" ContentType="$SHEET_TYPE.styles+xml"/>""" +
                sheets.joinToString("") { (id) -> """<Override PartName="/xl/worksheets/sheet$id.xml" ContentType="$SHEET_TYPE.worksheet+xml"/>""" } +
                "</Types>",
            "_rels/.rels" to """<Relationships xmlns="$PACKAGE_REL_NS">""" +
                """<Relationship Id="rId1" Type="$REL_NS/officeDocument" Target="xl/workbook.xml"/></Relationships>""",
            "xl/workbook.xml" to """<workbook xmlns="$MAIN_NS" xmlns:r="$REL_NS"><sheets>""" +
                sheets.joinToString("") { (id, sheet) -> """<sheet name="${BomXlsxWriter.escape(sheet.title)}" sheetId="$id" r:id="rId$id"/>""" } +
                "</sheets></workbook>",
            "xl/_rels/workbook.xml.rels" to """<Relationships xmlns="$PACKAGE_REL_NS">""" +
                sheets.joinToString("") { (id) -> """<Relationship Id="rId$id" Type="$REL_NS/worksheet" Target="worksheets/sheet$id.xml"/>""" } +
                """<Relationship Id="rId${sheets.size + 1}" Type="$REL_NS/styles" Target="styles.xml"/></Relationships>""",
            "xl/styles.xml" to STYLES,
        ) + sheets.map { (id, sheet) -> "xl/worksheets/sheet$id.xml" to sheetXml(sheet) }
    }

    /** 순서대로 기본, 텍스트(서식 49 `@`), 굵은 머리글. */
    private const val STYLES = """<styleSheet xmlns="$MAIN_NS">""" +
        """<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>""" +
        """<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>""" +
        """<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>""" +
        """<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>""" +
        """<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>""" +
        """<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>""" +
        """<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs></styleSheet>"""

    private fun sheetXml(sheet: ImportSheet): String = buildString {
        append("""<worksheet xmlns="$MAIN_NS"><sheetViews><sheetView workbookViewId="0">""")
        append("""<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>""")
        sheet.columns.forEachIndexed { index, column ->
            val style = if (column == ImportColumn.QUANTITY) "" else """ style="$TEXT_STYLE""""
            append("""<col min="${index + 1}" max="${index + 1}" width="${widthOf(column)}"$style customWidth="1"/>""")
        }
        append("""</cols><sheetData><row r="1">""")
        sheet.columns.forEachIndexed { index, column ->
            append("""<c r="${'A' + index}1" s="$HEADER_STYLE" t="inlineStr"><is><t>${BomXlsxWriter.escape(column.header)}</t></is></c>""")
        }
        append("</row></sheetData></worksheet>")
    }

    private fun widthOf(column: ImportColumn) = when (column) {
        ImportColumn.NAME -> 32
        ImportColumn.DESCRIPTION, ImportColumn.NOTE -> 40
        ImportColumn.QUANTITY -> 14
        ImportColumn.UNIT -> 10
        else -> 20
    }
}
