package studio.plm.pdm.bom

import org.springframework.http.ContentDisposition
import org.springframework.http.HttpHeaders
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.multipart.MultipartFile
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.PlmException
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor
import java.io.IOException
import java.security.MessageDigest
import java.util.HexFormat

/** 품목·EBOM 엑셀 일괄 등록. 파일은 트랜잭션 밖에서 읽고 저장하지 않으며, 이름과 내용을 로그에 남기지 않는다. */
@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/import")
class PartBomBulkImportController(private val service: PartBomBulkImportService) {
    private val parser = BulkImportXlsxParser()

    @GetMapping("/template")
    fun template(@PathVariable scopeId: String, actor: Actor): ResponseEntity<ByteArray> {
        service.requireTemplateAccess(scopeId, actor)
        return ResponseEntity.ok()
            .contentType(MediaType.parseMediaType(BomXlsxWriter.MEDIA_TYPE))
            .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename(BulkImportTemplateWriter.FILE_NAME).build().toString())
            .header("X-Content-Type-Options", "nosniff")
            .header(HttpHeaders.CACHE_CONTROL, "private, no-store")
            .body(BulkImportTemplateWriter.write())
    }

    @PostMapping("/preview")
    fun preview(@PathVariable scopeId: String, actor: Actor, @RequestParam("file") file: MultipartFile): ImportPreview {
        val bytes = read(file)
        return service.preview(scopeId, actor, sha256(bytes), parser.parse(bytes))
    }

    @PostMapping("/commit")
    fun commit(
        @PathVariable scopeId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestParam("file") file: MultipartFile,
        @RequestParam previewSha256: String,
        @RequestParam(defaultValue = "false") confirmUpdates: Boolean,
    ): ImportResult {
        val bytes = read(file)
        if (sha256(bytes) != previewSha256) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "previewSha256", "미리보기한 파일과 다릅니다. 다시 미리보기하세요.")
        }
        return service.commit(scopeId, actor, expected.value, confirmUpdates, parser.parse(bytes))
    }

    private fun read(file: MultipartFile): ByteArray = try {
        file.bytes
    } catch (_: IOException) {
        throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "file", "파일을 읽을 수 없습니다.")
    }

    private fun sha256(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
}
