package studio.plm.pdm.bom

import org.xml.sax.Attributes
import org.xml.sax.InputSource
import org.xml.sax.SAXException
import org.xml.sax.helpers.DefaultHandler
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.math.BigDecimal
import java.math.MathContext
import java.util.zip.ZipInputStream
import javax.xml.XMLConstants
import javax.xml.parsers.ParserConfigurationException
import javax.xml.parsers.SAXParserFactory

/** 양식의 열. [key]는 미리보기 응답의 값 이름이다. */
enum class ImportColumn(val title: String, val key: String, val required: Boolean, val identifier: Boolean = false) {
    NUMBER("품번", "number", required = true, identifier = true),
    NAME("이름", "name", required = true),
    DESCRIPTION("설명", "description", required = false),
    PARENT_NUMBER("모품번", "parentNumber", required = true, identifier = true),
    CHILD_NUMBER("자품번", "childNumber", required = true, identifier = true),
    QUANTITY("수량", "quantity", required = true),
    UNIT("단위", "unit", required = true),
    NOTE("비고", "note", required = false),
    ;

    /** 양식에 적는 머리글. 필수 열에는 `*`를 붙인다. */
    val header: String get() = if (required) "$title*" else title
}

enum class ImportSheet(val title: String, val columns: List<ImportColumn>) {
    PARTS("품목", listOf(ImportColumn.NUMBER, ImportColumn.NAME, ImportColumn.DESCRIPTION, ImportColumn.UNIT)),
    BOM("BOM", listOf(ImportColumn.PARENT_NUMBER, ImportColumn.CHILD_NUMBER, ImportColumn.QUANTITY, ImportColumn.UNIT, ImportColumn.NOTE)),
}

/** 엑셀 한 행의 문제. [row]는 엑셀의 행 번호다. 셀 내용은 메시지에 넣지 않는다. */
data class ImportError(val sheet: String, val row: Int, val column: String?, val code: String, val message: String)

/** 값이 있는 데이터 행. 빈 셀은 [values]에 없고, 읽지 못한 셀은 [unreadable]에 있다. */
internal class ImportRow(val sheet: ImportSheet, val number: Int, val values: Map<ImportColumn, String>, val unreadable: Set<ImportColumn>)

internal class ParsedImport(val rows: List<ImportRow>, val errors: List<ImportError>) {
    fun rowsOf(sheet: ImportSheet) = rows.filter { it.sheet == sheet }
}

/** 파일 하나를 읽는 상한. [bytes]는 올린 파일과 실제로 풀린 모든 항목의 합계에 각각 적용한다. */
internal data class ImportLimits(val bytes: Long = 20L * 1024 * 1024, val entries: Int = 200, val rows: Int = 2000)

/**
 * 일괄 등록 양식을 JDK의 ZIP과 SAX만으로 읽는다. 파일을 저장하지 않고 매크로·외부 링크를 따라가지 않는다.
 *
 * 파일·양식·상한 오류는 400으로 거절하고, 셀 하나의 문제는 행 번호와 함께 [ParsedImport.errors]에 모은다.
 * ZIP 머리말에 적힌 크기는 믿지 않고 읽으면서 센다.
 */
internal class BulkImportXlsxParser(private val limits: ImportLimits = ImportLimits()) {
    fun parse(bytes: ByteArray): ParsedImport {
        if (bytes.size > limits.bytes) throw tooLarge("파일은 ${limits.bytes / MEGABYTE}MB까지 올릴 수 있습니다.")
        val entries = try {
            unzip(bytes)
        } catch (_: IOException) {
            throw unreadable()
        } catch (_: IllegalArgumentException) {
            // 항목 이름의 인코딩이 잘못됐다.
            throw unreadable()
        }
        val workbookPath = relationships(entries, "").values.singleOrNull { it.type.endsWith("/officeDocument") }?.path ?: throw unreadable()
        val sheets = sheetPaths(entries, workbookPath)
        val parts = relationships(entries, workbookPath).values
        val strings = parts.firstOrNull { it.type.endsWith("/sharedStrings") }
            ?.let { SharedStrings().also { handler -> read(entries, it.path, handler) }.values }
            .orEmpty()
        val dateStyles = parts.firstOrNull { it.type.endsWith("/styles") }
            ?.let { DateStyles().also { handler -> read(entries, it.path, handler) }.indexes }
            .orEmpty()

        val rows = mutableListOf<ImportRow>()
        val errors = mutableListOf<ImportError>()
        ImportSheet.entries.forEach { sheet ->
            val handler = SheetHandler(sheet, strings, dateStyles, rows.size, limits.rows)
            read(entries, sheets.getValue(sheet), handler)
            handler.requireHeader()
            rows += handler.rows
            errors += handler.errors
        }
        if (rows.isEmpty()) throw PlmException.invalidInput(ViolationCode.REQUIRED, FIELD, "두 시트에 등록할 행이 없습니다.")
        return ParsedImport(rows, errors)
    }

    /** 쓰지 않는 항목도 끝까지 풀어 크기에 넣는다. */
    private fun unzip(bytes: ByteArray): Map<String, ByteArray> {
        val entries = mutableMapOf<String, ByteArray>()
        var count = 0
        var total = 0L
        ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            val buffer = ByteArray(BUFFER_SIZE)
            while (true) {
                val entry = zip.nextEntry ?: break
                if (++count > limits.entries) throw outOfRange("파일 안의 항목은 ${limits.entries}개를 넘을 수 없습니다.")
                val wanted = entry.name.endsWith(".xml") || entry.name.endsWith(".rels")
                val content = ByteArrayOutputStream()
                while (true) {
                    val read = zip.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > limits.bytes) throw tooLarge("압축을 푼 내용이 ${limits.bytes / MEGABYTE}MB를 넘습니다.")
                    if (wanted) content.write(buffer, 0, read)
                }
                if (wanted && entries.put(entry.name.removePrefix("/"), content.toByteArray()) != null) throw unreadable()
            }
        }
        if (count == 0) throw unreadable()
        return entries
    }

    /** 폴더가 길고 연결이 많은 파일에서 연결마다 경로를 만들지 않도록, 쓰는 연결의 [path]만 푼다. */
    private class Relationship(val type: String, private val folder: String, private val target: String) {
        val path get() = resolve(folder, target)
    }

    /** [source] 항목의 내부 연결. 외부 연결은 버린다. 빈 문자열은 패키지 자신이다. */
    private fun relationships(entries: Map<String, ByteArray>, source: String): Map<String, Relationship> {
        val folder = source.substringBeforeLast('/', "")
        val path = listOf(folder, "_rels", "${source.substringAfterLast('/')}.rels").filter { it.isNotEmpty() }.joinToString("/")
        val found = mutableMapOf<String, Relationship>()
        read(
            entries, path,
            object : DefaultHandler() {
                override fun startElement(uri: String?, localName: String, qName: String?, attributes: Attributes) {
                    if (localName != "Relationship" || attributes.getValue("TargetMode") == "External") return
                    val id = attributes.getValue("Id") ?: throw unreadable()
                    val target = attributes.getValue("Target") ?: throw unreadable()
                    found[id] = Relationship(attributes.getValue("Type").orEmpty(), folder, target)
                }
            },
        )
        return found
    }

    private fun sheetPaths(entries: Map<String, ByteArray>, workbookPath: String): Map<ImportSheet, String> {
        val names = mutableListOf<Pair<String, String>>()
        read(
            entries, workbookPath,
            object : DefaultHandler() {
                override fun startElement(uri: String?, localName: String, qName: String?, attributes: Attributes) {
                    if (localName != "sheet" || uri !in MAIN_NAMESPACES) return
                    val id = REL_NAMESPACES.firstNotNullOfOrNull { attributes.getValue(it, "id") } ?: throw unreadable()
                    names += attributes.getValue("name").orEmpty() to id
                }
            },
        )
        val expected = ImportSheet.entries.map { it.title }
        if (names.map { it.first }.sorted() != expected.sorted()) {
            throw invalidFormat("시트는 ${expected.joinToString(", ") { "'$it'" }} 두 개여야 합니다. 양식을 다시 받아 옮겨 적으세요.")
        }
        val targets = relationships(entries, workbookPath)
        return ImportSheet.entries.associateWith { sheet -> targets[names.first { it.first == sheet.title }.second]?.path ?: throw unreadable() }
    }

    private fun read(entries: Map<String, ByteArray>, path: String, handler: DefaultHandler) {
        val content = entries[path] ?: throw unreadable()
        try {
            val reader = saxFactory().newSAXParser().xmlReader
            reader.contentHandler = handler
            reader.errorHandler = handler
            reader.setEntityResolver { _, _ -> throw SAXException("외부 엔티티를 읽지 않습니다.") }
            reader.parse(InputSource(ByteArrayInputStream(content)))
        } catch (_: SAXException) {
            throw unreadable()
        } catch (_: IOException) {
            throw unreadable()
        } catch (e: ParserConfigurationException) {
            throw IllegalStateException("안전한 XML 설정을 쓸 수 없습니다.", e)
        }
    }

    private fun saxFactory(): SAXParserFactory = SAXParserFactory.newDefaultInstance().apply {
        isNamespaceAware = true
        isXIncludeAware = false
        setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true)
        setFeature("http://apache.org/xml/features/disallow-doctype-decl", true)
        setFeature("http://xml.org/sax/features/external-general-entities", false)
        setFeature("http://xml.org/sax/features/external-parameter-entities", false)
        setFeature("http://apache.org/xml/features/nonvalidating/load-external-dtd", false)
    }

    /** 셀 글자를 모은다. 후리가나(`rPh`)는 값이 아니므로 뺀다. */
    private abstract class TextHandler : DefaultHandler() {
        protected val text = StringBuilder()
        private var capturing = false
        private var phonetic = 0

        protected fun open(name: String, captured: Boolean) {
            if (name == "rPh") phonetic++
            capturing = captured && phonetic == 0
        }

        protected fun close(name: String) {
            if (name == "rPh") phonetic--
            capturing = false
        }

        override fun characters(ch: CharArray, start: Int, length: Int) {
            if (!capturing) return
            text.appendRange(ch, start, start + length)
            if (text.length > MAX_RAW_CELL_LENGTH) throw outOfRange("셀 하나는 ${BomXlsxWriter.MAX_CELL_LENGTH}자를 넘을 수 없습니다.")
        }

        protected fun decoded(): String {
            val value = ESCAPE.replace(text) { it.groupValues[1].toInt(16).toChar().toString() }
            if (value.length > BomXlsxWriter.MAX_CELL_LENGTH) throw outOfRange("셀 하나는 ${BomXlsxWriter.MAX_CELL_LENGTH}자를 넘을 수 없습니다.")
            return value
        }
    }

    private class SharedStrings : TextHandler() {
        /** 앞뒤 공백을 뺀 값. 여러 셀이 같은 글자를 가리켜도 다시 훑거나 복사하지 않게 여기서 한 번만 정리한다. */
        val values = mutableListOf<String>()
        private var inItem = false

        override fun startElement(uri: String?, localName: String, qName: String?, attributes: Attributes) {
            if (localName == "si") {
                // 겹치면 바깥 항목이 안쪽 글자를 다시 담아 깊이만큼 불어난다.
                if (inItem) throw unreadable()
                inItem = true
                text.setLength(0)
            }
            open(localName, localName == "t")
        }

        override fun endElement(uri: String?, localName: String, qName: String?) {
            close(localName)
            if (localName == "si") {
                inItem = false
                values += decoded().trim()
            }
        }
    }

    /** 숫자를 날짜나 시간으로 보여 주는 셀 서식의 순번. 셀의 `s`가 가리키는 `cellXfs`만 센다. */
    private class DateStyles : DefaultHandler() {
        val indexes = mutableSetOf<Int>()
        private val customDates = mutableMapOf<Int, Boolean>()
        private var list = ""
        private var next = 0

        override fun startElement(uri: String?, localName: String, qName: String?, attributes: Attributes) {
            if (uri !in MAIN_NAMESPACES) return
            when (localName) {
                // 조건부 서식(`dxfs`)에도 `numFmt`가 있으므로 어느 목록 안인지 본다.
                "numFmts", "cellStyleXfs", "cellXfs", "dxfs" -> list = localName
                "numFmt" -> if (list == "numFmts") {
                    attributes.getValue("numFmtId")?.toIntOrNull()?.let { customDates[it] = isDate(attributes.getValue("formatCode").orEmpty()) }
                }
                "xf" -> if (list == "cellXfs") {
                    val format = attributes.getValue("numFmtId")?.toIntOrNull() ?: 0
                    if (customDates[format] ?: (format in BUILT_IN_DATES)) indexes += next
                    next++
                }
            }
        }

        /**
         * 따옴표·이스케이프·색·로캘처럼 그대로 보이거나 꾸미는 부분을 건너뛰고 날짜나 시간 자리가 있는지 본다.
         *
         * `e`는 `ge`, `ee`처럼 연도이고 `g`는 하나만 써도 연호이지만, `0.0E+00`의 지수나 `0 EA`, `0.0 g`의 글자이기도 하다.
         * 한 구역에 숫자 자리와 날짜를 함께 쓸 수 없으므로 숫자 자리가 없는 구역의 `e`와 `g`만 날짜로 본다.
         *
         * 서식의 길이를 믿을 수 없으므로 앞에서부터 한 번만 훑는다. 닫히지 않은 따옴표와 괄호 뒤는 보지 않는다.
         */
        private fun isDate(code: String): Boolean {
            var at = 0
            var hasEra = false
            var hasValue = false
            while (at < code.length) {
                when (val char = code[at].lowercaseChar()) {
                    '"' -> at = code.indexOf('"', at + 1).also { if (it < 0) return hasEra && !hasValue }
                    '\\', '_', '*' -> at++
                    ';' -> {
                        if (hasEra && !hasValue) return true
                        hasEra = false
                        hasValue = false
                    }
                    '0', '#', '?', '@' -> hasValue = true
                    'e' -> hasEra = true
                    '[' -> {
                        val end = code.indexOf(']', at).also { if (it < 0) return hasEra && !hasValue }
                        // `[h]`처럼 한 글자만 되풀이한 괄호는 경과 시간이다.
                        val unit = code[at + 1].lowercaseChar()
                        if (unit in "hms" && (at + 1 until end).all { code[it].lowercaseChar() == unit }) return true
                        at = end
                    }
                    'g' -> if (code.startsWith("General", at, ignoreCase = true)) {
                        at += "General".length - 1
                        hasValue = true
                    } else if (code.startsWith("gg", at, ignoreCase = true)) return true else hasEra = true
                    // `aaa`는 요일, `bb`는 불기 연도다.
                    'a' -> if (code.startsWith("aaa", at, ignoreCase = true)) return true
                    'b' -> if (code.startsWith("bb", at, ignoreCase = true)) return true
                    else -> if (char in "ymdhs") return true
                }
                at++
            }
            return hasEra && !hasValue
        }
    }

    private class SheetHandler(
        private val sheet: ImportSheet,
        private val strings: List<String>,
        private val dateStyles: Set<Int>,
        private val rowsBefore: Int,
        private val maxRows: Int,
    ) : TextHandler() {
        val rows = mutableListOf<ImportRow>()
        val errors = mutableListOf<ImportError>()
        private var headerSeen = false

        private var row = 0
        private var column = 0
        private var inRow = false
        private var inCell = false
        private var type = ""
        private var formula = false
        private var style = 0
        private val header = mutableMapOf<Int, String>()
        private val values = mutableMapOf<ImportColumn, String>()
        private val unreadable = mutableSetOf<ImportColumn>()
        private var filled = false

        override fun startElement(uri: String?, localName: String, qName: String?, attributes: Attributes) {
            if (uri !in MAIN_NAMESPACES) return
            when {
                localName == "row" && !inRow -> startRow(attributes.getValue("r"))
                localName == "c" && inRow && !inCell -> startCell(attributes.getValue("r"), attributes.getValue("t"), attributes.getValue("s"))
                localName == "f" && inCell -> formula = true
            }
            open(localName, inCell && (localName == "v" || localName == "t"))
        }

        override fun endElement(uri: String?, localName: String, qName: String?) {
            if (uri !in MAIN_NAMESPACES) return
            close(localName)
            when {
                localName == "c" && inCell -> endCell()
                localName == "row" && inRow -> endRow()
            }
        }

        private fun startRow(reference: String?) {
            val next = if (reference == null) row + 1 else reference.toIntOrNull() ?: throw unreadable()
            if (next <= row || next > MAX_EXCEL_ROW) throw unreadable()
            row = next
            column = 0
            inRow = true
            filled = false
            values.clear()
            unreadable.clear()
        }

        private fun startCell(reference: String?, cellType: String?, cellStyle: String?) {
            val next = if (reference == null) column + 1 else columnOf(reference)
            if (next <= column || next > MAX_EXCEL_COLUMN) throw unreadable()
            column = next
            inCell = true
            type = cellType ?: "n"
            style = cellStyle?.toIntOrNull() ?: 0
            formula = false
            text.setLength(0)
        }

        private fun columnOf(reference: String): Int {
            val match = CELL_REFERENCE.matchEntire(reference) ?: throw unreadable()
            if (match.groupValues[2].toInt() != row) throw unreadable()
            return match.groupValues[1].fold(0) { sum, char -> sum * 26 + (char - 'A' + 1) }
        }

        private fun endCell() {
            inCell = false
            if (row == 1) {
                val value = if (formula) "=" else (textOf() ?: numberOf()?.toPlainString() ?: text.toString()).trim()
                if (value.isNotEmpty()) header[column] = value
                return
            }
            val target = sheet.columns.getOrNull(column - 1)
            if (!formula && type != "e" && text.isBlank()) return
            if (target == null) {
                fail(null, ViolationCode.INVALID_FORMAT, "양식에 없는 열에 값이 있습니다. 값을 지우거나 알맞은 열로 옮기세요.")
                return
            }
            when {
                formula -> fail(target, ViolationCode.INVALID_FORMAT, "수식은 읽지 않습니다. 계산된 값을 입력하세요.")
                type == "e" -> fail(target, ViolationCode.INVALID_FORMAT, "오류가 있는 셀입니다. 값을 다시 입력하세요.")
                type == "n" -> numeric(target)
                else -> {
                    val value = textOf()
                    if (value == null) {
                        fail(target, ViolationCode.INVALID_FORMAT, "지원하지 않는 셀 형식입니다. 텍스트나 숫자로 입력하세요.")
                    } else if (value.isNotBlank()) {
                        filled = true
                        values[target] = value.trim()
                    }
                }
            }
        }

        private fun numeric(target: ImportColumn) {
            if (target.identifier) {
                fail(target, ViolationCode.INVALID_FORMAT, "숫자로 입력돼 앞자리 0이 사라졌을 수 있습니다. 텍스트로 입력하세요.")
                return
            }
            if (style in dateStyles) {
                // 1/2을 입력하면 엑셀이 날짜로 바꿔 일련번호 46024로 저장한다. 원래 입력한 값은 파일에 남지 않는다.
                fail(target, ViolationCode.INVALID_FORMAT, "날짜나 시간으로 바뀐 값입니다. 셀 서식을 텍스트로 바꾸고 다시 입력하세요.")
                return
            }
            val number = numberOf()
            if (number == null) {
                fail(target, ViolationCode.INVALID_FORMAT, "숫자를 읽을 수 없습니다. 값을 다시 입력하세요.")
            } else {
                filled = true
                values[target] = number.toPlainString()
            }
        }

        /** 글자 셀의 값. 글자 형식이 아니면 null이다. */
        private fun textOf(): String? = when (type) {
            "s" -> strings.getOrNull(text.trim().toString().toIntOrNull() ?: -1) ?: throw unreadable()
            "inlineStr" -> decoded()
            else -> null
        }

        /** 엑셀이 보이는 유효 숫자 15자리로 정리한다. 0.1+0.2처럼 저장된 이진 오차를 없앤다. */
        private fun numberOf(): BigDecimal? {
            if (type != "n") return null
            val number = text.trim().toString().takeIf { it.length <= MAX_NUMBER_LENGTH }?.toBigDecimalOrNull() ?: return null
            // 지수가 큰 값을 자릿수만큼 펼치지 않는다. 배정밀도의 범위 밖은 엑셀이 쓰지 않는다.
            if (number.scale() !in -MAX_EXPONENT..MAX_EXPONENT) return null
            return number.round(MathContext(15)).let { if (it.signum() == 0) BigDecimal.ZERO else it.stripTrailingZeros() }
        }

        private fun fail(target: ImportColumn?, code: ViolationCode, message: String) {
            filled = true
            target?.let { unreadable += it }
            errors += ImportError(sheet.title, row, target?.title, code.name, message)
        }

        private fun endRow() {
            inRow = false
            if (row == 1) {
                requireHeader()
                return
            }
            if (!filled) return
            requireHeader()
            if (rowsBefore + rows.size >= maxRows) throw outOfRange("두 시트의 데이터는 합계 ${maxRows}행을 넘을 수 없습니다. 파일을 나눠 올리세요.")
            rows += ImportRow(sheet, row, values.toMap(), unreadable.toSet())
        }

        fun requireHeader() {
            if (headerSeen) return
            val matches = header.size == sheet.columns.size &&
                sheet.columns.withIndex().all { (index, column) -> header[index + 1] == column.header || header[index + 1] == column.title }
            if (!matches) {
                throw invalidFormat("'${sheet.title}' 시트의 첫 행은 ${sheet.columns.joinToString(", ") { it.header }} 순서여야 합니다. 양식을 다시 받아 옮겨 적으세요.")
            }
            headerSeen = true
        }
    }

    private companion object {
        const val FIELD = "file"
        const val MEGABYTE = 1024 * 1024
        const val BUFFER_SIZE = 8192
        const val MAX_EXCEL_ROW = 1_048_576
        const val MAX_EXCEL_COLUMN = 16_384
        const val MAX_NUMBER_LENGTH = 64
        const val MAX_EXPONENT = 400

        /** 한 글자가 `_xHHHH_`의 일곱 글자로 저장될 수 있다. */
        const val MAX_RAW_CELL_LENGTH = BomXlsxWriter.MAX_CELL_LENGTH * 7

        /** 서식 문자열 없이 쓰는 날짜·시간 서식의 번호. 27~36과 50~58은 한국어·중국어·일본어 엑셀의 날짜다. */
        val BUILT_IN_DATES = (14..22) + (27..36) + (45..47) + (50..58)
        val ESCAPE = Regex("_x([0-9A-Fa-f]{4})_")
        val CELL_REFERENCE = Regex("^([A-Z]{1,3})([1-9][0-9]{0,6})$")
        val MAIN_NAMESPACES = setOf("http://schemas.openxmlformats.org/spreadsheetml/2006/main", "http://purl.oclc.org/ooxml/spreadsheetml/main")
        val REL_NAMESPACES = listOf(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://purl.oclc.org/ooxml/officeDocument/relationships",
        )

        fun resolve(folder: String, target: String): String {
            val parts = ArrayDeque(if (target.startsWith("/") || folder.isEmpty()) emptyList() else folder.split('/'))
            target.split('/').forEach { part ->
                when (part) {
                    "", "." -> Unit
                    ".." -> parts.removeLastOrNull() ?: throw unreadable()
                    else -> parts.addLast(part)
                }
            }
            return parts.joinToString("/")
        }

        fun unreadable() = invalidFormat("엑셀(.xlsx) 파일을 읽을 수 없습니다. 암호나 손상이 없는지 확인하고 다시 저장해 올리세요.")
        fun invalidFormat(message: String) = PlmException.invalidInput(ViolationCode.INVALID_FORMAT, FIELD, message)
        fun outOfRange(message: String) = PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, FIELD, message)
        fun tooLarge(message: String) = PlmException.invalidInput(ViolationCode.FILE_TOO_LARGE, FIELD, message)
    }
}
