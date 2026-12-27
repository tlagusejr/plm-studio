package studio.plm.pdm.testkit

import java.io.ByteArrayOutputStream
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** 일괄 등록 테스트용 합성 워크북. 셀은 글자이거나 [Raw]로 적은 XML이다. 작은 정상 파일만 만든다. */
class ImportWorkbook(
    private val parts: List<List<Any?>> = emptyList(),
    private val bom: List<List<Any?>> = emptyList(),
    private val partHeader: List<String> = PART_HEADER,
    private val bomHeader: List<String> = BOM_HEADER,
    private val sheetNames: List<String> = listOf("품목", "BOM"),
    private val sharedStrings: Boolean = false,
    /** 항목 이름 → 내용. 같은 이름이면 바꾸고 없으면 더한다. */
    private val replace: Map<String, String> = emptyMap(),
    private val stored: Boolean = false,
    /** `xl/styles.xml`의 내용. 없으면 서식 파일을 만들지 않는다. */
    private val styles: String? = null,
) {
    /** `<c>` 안쪽 XML과 형식, 셀 서식의 순번. 예: `Raw("n", "<v>1.5</v>")`. */
    data class Raw(val type: String?, val xml: String, val style: Int? = null)

    fun bytes(): ByteArray {
        val strings = mutableListOf<String>()
        val sheets = listOf(partHeader to parts, bomHeader to bom).map { (header, rows) -> sheet(listOf(header) + rows, strings) }
        val entries = linkedMapOf(
            "_rels/.rels" to """<Relationships xmlns="$PACKAGE_REL"><Relationship Id="r1" Type="$REL/officeDocument" Target="xl/workbook.xml"/></Relationships>""",
            "xl/workbook.xml" to """<workbook xmlns="$MAIN" xmlns:r="$REL"><sheets>""" +
                sheetNames.mapIndexed { i, name -> """<sheet name="$name" sheetId="${i + 1}" r:id="s${i + 1}"/>""" }.joinToString("") + "</sheets></workbook>",
            "xl/_rels/workbook.xml.rels" to """<Relationships xmlns="$PACKAGE_REL">""" +
                sheetNames.indices.joinToString("") { """<Relationship Id="s${it + 1}" Type="$REL/worksheet" Target="/xl/worksheets/sheet${it + 1}.xml"/>""" } +
                (if (sharedStrings) """<Relationship Id="st" Type="$REL/sharedStrings" Target="sharedStrings.xml"/>""" else "") +
                (if (styles != null) """<Relationship Id="sy" Type="$REL/styles" Target="styles.xml"/>""" else "") + "</Relationships>",
        )
        sheets.forEachIndexed { i, xml -> entries["xl/worksheets/sheet${i + 1}.xml"] = xml }
        if (sharedStrings) entries["xl/sharedStrings.xml"] = """<sst xmlns="$MAIN">${strings.joinToString("") { "<si><t>${escape(it)}</t></si>" }}</sst>"""
        styles?.let { entries["xl/styles.xml"] = it }
        entries += replace
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zip ->
            entries.forEach { (name, xml) ->
                val content = xml.toByteArray()
                val entry = ZipEntry(name)
                if (stored) {
                    entry.method = ZipEntry.STORED
                    entry.size = content.size.toLong()
                    entry.crc = CRC32().apply { update(content) }.value
                }
                zip.putNextEntry(entry)
                zip.write(content)
                zip.closeEntry()
            }
        }
        return out.toByteArray()
    }

    private fun sheet(rows: List<List<Any?>>, strings: MutableList<String>) = buildString {
        append("""<worksheet xmlns="$MAIN"><sheetData>""")
        rows.forEachIndexed { r, row ->
            append("""<row r="${r + 1}">""")
            row.forEachIndexed { c, value ->
                val ref = "${'A' + c}${r + 1}"
                when {
                    value == null -> Unit
                    value is Raw -> append("""<c r="$ref"${value.style?.let { " s=\"$it\"" }.orEmpty()}${value.type?.let { " t=\"$it\"" }.orEmpty()}>${value.xml}</c>""")
                    sharedStrings -> {
                        strings += value.toString()
                        append("""<c r="$ref" t="s"><v>${strings.lastIndex}</v></c>""")
                    }
                    else -> append("""<c r="$ref" t="inlineStr"><is><t>${escape(value.toString())}</t></is></c>""")
                }
            }
            append("</row>")
        }
        append("</sheetData></worksheet>")
    }

    companion object {
        val PART_HEADER = listOf("품번*", "이름*", "설명", "단위*")
        val BOM_HEADER = listOf("모품번*", "자품번*", "수량*", "단위*", "비고")
        const val MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
        private const val REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        private const val PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships"

        fun number(value: String, style: Int? = null) = Raw(null, "<v>$value</v>", style)

        private fun escape(value: String) = value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    }
}
