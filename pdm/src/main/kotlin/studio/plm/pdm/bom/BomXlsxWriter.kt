package studio.plm.pdm.bom

import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import java.io.ByteArrayOutputStream
import java.io.Writer
import java.time.LocalDateTime
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** 내보내기 한 행. [position]은 라인의 정렬 번호이며 루트 행에는 없다. */
data class BomExportRow(
    val level: Int,
    val parentPartNumber: String,
    val position: Int?,
    val partNumber: String,
    val name: String,
    val partRevision: String,
    val quantity: String,
    val totalQuantity: String,
    val unit: String,
    val note: String,
    val hasChildBom: Boolean,
)

/**
 * 시트 하나짜리 XLSX를 JDK의 ZIP만으로 만든다.
 *
 * 모든 셀은 inline text다. `=`로 시작하는 값도 수식이 아니며, 수량은 숫자 셀이 아니라서 Excel의 15자리 반올림을 받지 않는다.
 * ZIP 시각을 고정해 같은 입력은 같은 바이트가 된다.
 */
internal object BomXlsxWriter {
    const val MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

    /** Excel 셀 하나의 문자(UTF-16 코드 단위) 상한. */
    const val MAX_CELL_LENGTH = 32767

    /** 데이터 행 상한은 루트 1행과 전개 라인 [MAX_BOM_NODES]개다. 머리글 행은 세지 않는다. */
    const val MAX_ROWS = MAX_BOM_NODES + 1

    val HEADER = listOf("레벨", "상위 품번", "순번", "품번", "품명", "품목 개정", "수량", "누계 수량", "단위", "비고", "하위 BOM")
    private val WIDTHS = listOf(6, 18, 6, 18, 32, 10, 14, 18, 8, 40, 9)
    private val FIXED_TIME = LocalDateTime.of(2000, 1, 1, 0, 0)
    private const val DECLARATION = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"""
    private const val MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    private const val REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    private const val PACKAGE_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

    private val STATIC_PARTS = listOf(
        "[Content_Types].xml" to
            """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">""" +
            """<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>""" +
            """<Default Extension="xml" ContentType="application/xml"/>""" +
            """<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>""" +
            """<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>""" +
            """</Types>""",
        "_rels/.rels" to
            """<Relationships xmlns="$PACKAGE_REL_NS">""" +
            """<Relationship Id="rId1" Type="$REL_NS/officeDocument" Target="xl/workbook.xml"/>""" +
            """</Relationships>""",
        "xl/workbook.xml" to
            """<workbook xmlns="$MAIN_NS" xmlns:r="$REL_NS"><sheets><sheet name="BOM" sheetId="1" r:id="rId1"/></sheets></workbook>""",
        "xl/_rels/workbook.xml.rels" to
            """<Relationships xmlns="$PACKAGE_REL_NS">""" +
            """<Relationship Id="rId1" Type="$REL_NS/worksheet" Target="worksheets/sheet1.xml"/>""" +
            """</Relationships>""",
    )

    /** 상한을 넘는 입력은 일부만 쓰지 않고 400으로 거절한다. */
    fun write(rows: List<BomExportRow>): ByteArray {
        if (rows.size > MAX_ROWS) reject("BOM 내보내기는 루트를 포함해 ${MAX_ROWS}행을 넘을 수 없습니다.")
        val cells = rows.map(::cellsOf)
        if (cells.any { row -> row.any { it.length > MAX_CELL_LENGTH } }) {
            reject("셀 하나는 ${MAX_CELL_LENGTH}자를 넘을 수 없습니다.")
        }
        val bytes = ByteArrayOutputStream()
        ZipOutputStream(bytes).use { zip ->
            STATIC_PARTS.forEach { (name, xml) -> zip.part(name) { it.write(xml) } }
            zip.part("xl/worksheets/sheet1.xml") { writeSheet(it, cells) }
        }
        return bytes.toByteArray()
    }

    private fun cellsOf(row: BomExportRow) = listOf(
        row.level.toString(),
        row.parentPartNumber,
        row.position?.toString().orEmpty(),
        row.partNumber,
        row.name,
        row.partRevision,
        row.quantity,
        row.totalQuantity,
        row.unit,
        row.note,
        if (row.hasChildBom) "Y" else "N",
    )

    private fun ZipOutputStream.part(name: String, content: (Writer) -> Unit) {
        putNextEntry(ZipEntry(name).apply { timeLocal = FIXED_TIME })
        val writer = bufferedWriter(Charsets.UTF_8)
        writer.write(DECLARATION)
        content(writer)
        writer.flush()
        closeEntry()
    }

    private fun writeSheet(out: Writer, rows: List<List<String>>) {
        out.write("""<worksheet xmlns="$MAIN_NS"><cols>""")
        WIDTHS.forEachIndexed { index, width ->
            out.write("""<col min="${index + 1}" max="${index + 1}" width="$width" customWidth="1"/>""")
        }
        out.write("</cols><sheetData>")
        writeRow(out, 1, HEADER)
        rows.forEachIndexed { index, row -> writeRow(out, index + 2, row) }
        out.write("</sheetData></worksheet>")
    }

    /** 빈 값은 셀을 만들지 않는다. */
    private fun writeRow(out: Writer, number: Int, values: List<String>) {
        out.write("""<row r="$number">""")
        values.forEachIndexed { index, value ->
            if (value.isEmpty()) return@forEachIndexed
            out.write("""<c r="${'A' + index}$number" t="inlineStr"><is><t xml:space="preserve">""")
            out.write(escape(value))
            out.write("</t></is></c>")
        }
        out.write("</row>")
    }

    /**
     * XML에 넣을 수 없는 문자와 CR은 OOXML의 `_xHHHH_`로 쓴다. 원문에 이미 있는 `_xHHHH_` 꼴은 앞 `_`를
     * `_x005F_`로 바꿔 글자 그대로 읽히게 한다.
     */
    fun escape(value: String): String = buildString(value.length) {
        var index = 0
        while (index < value.length) {
            val char = value[index]
            when {
                isUnrepresentable(value, index) -> append("_x").append(char.code.toString(16).uppercase().padStart(4, '0')).append('_')
                char == '_' && looksLikeEscape(value, index) -> append("_x005F_")
                char == '&' -> append("&amp;")
                char == '<' -> append("&lt;")
                char == '>' -> append("&gt;")
                else -> append(char)
            }
            index++
        }
    }

    private fun isUnrepresentable(value: String, index: Int): Boolean {
        val char = value[index]
        return when {
            char.isHighSurrogate() -> value.getOrNull(index + 1)?.isLowSurrogate() != true
            char.isLowSurrogate() -> value.getOrNull(index - 1)?.isHighSurrogate() != true
            else -> (char < ' ' && char != '\t' && char != '\n') || char == '\uFFFE' || char == '\uFFFF'
        }
    }

    /** [index]의 `_`가 읽는 쪽에서 이스케이프의 시작이 되는지. 닫는 `_`는 뒤에 붙는 이스케이프가 만들 수도 있다. */
    private fun looksLikeEscape(value: String, index: Int): Boolean {
        val close = index + 6
        if (close >= value.length || value[index + 1] != 'x') return false
        if ((index + 2 until close).any { value[it] !in "0123456789ABCDEFabcdef" }) return false
        return value[close] == '_' || isUnrepresentable(value, close)
    }

    private fun reject(message: String): Nothing = throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "export", message)
}
