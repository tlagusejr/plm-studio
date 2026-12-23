package studio.plm.it.pdm.bom

import org.w3c.dom.Element
import java.io.ByteArrayInputStream
import java.util.zip.ZipInputStream
import javax.xml.parsers.DocumentBuilderFactory

/** 내려받은 BOM XLSX의 시트를 행별 11개 열 문자열로 읽는다. 없는 셀은 빈 문자열이다. H2와 MySQL 검증이 함께 쓴다. */
object BomXlsxReader {
    val HEADER = listOf("레벨", "상위 품번", "순번", "품번", "품명", "품목 개정", "수량", "누계 수량", "단위", "비고", "하위 BOM")

    fun rows(bytes: ByteArray): List<List<String>> {
        val entries = ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            generateSequence { zip.nextEntry }.associate { it.name to zip.readBytes() }
        }
        val sheet = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
            .newDocumentBuilder().parse(ByteArrayInputStream(entries.getValue("xl/worksheets/sheet1.xml"))).documentElement
        check(sheet.all("f").isEmpty()) { "수식 셀이 있습니다." }
        return sheet.all("row").map { row ->
            val values = MutableList(HEADER.size) { "" }
            row.all("c").forEach { cell ->
                check(cell.getAttribute("t") == "inlineStr") { "inline text가 아닌 셀: ${cell.getAttribute("r")}" }
                values[cell.getAttribute("r")[0] - 'A'] = Regex("_x([0-9A-Fa-f]{4})_").replace(cell.all("t").single().textContent) {
                    it.groupValues[1].toInt(16).toChar().toString()
                }
            }
            values.toList()
        }
    }

    private fun Element.all(tag: String): List<Element> =
        getElementsByTagNameNS("*", tag).let { list -> (0 until list.length).map { list.item(it) as Element } }
}
