package studio.plm.pdm.vault

import org.springframework.core.io.InputStreamResource
import org.springframework.http.ContentDisposition
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.multipart.MultipartFile
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.user.Actor
import studio.plm.pdm.api.DocumentCreate
import studio.plm.pdm.api.DocumentPut
import studio.plm.pdm.api.PdmRevisionCreate

@RestController
@RequestMapping("/api/v1/pdm/scopes/{scopeId}/documents")
class DocumentController(private val service: DocumentService) {
    @GetMapping
    fun list(@PathVariable scopeId: String, @RequestParam(required = false) q: String?, actor: Actor) =
        service.list(scopeId, q, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(
        @PathVariable scopeId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: DocumentCreate,
    ) = service.create(scopeId, actor, expected.value, input)

    @GetMapping("/{documentId}")
    fun detail(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        @RequestParam(required = false) revisionId: String?,
        actor: Actor,
    ) = service.get(scopeId, documentId, revisionId, actor)

    @PutMapping("/{documentId}")
    fun put(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: DocumentPut,
    ) = service.put(scopeId, documentId, actor, expected.value, input)

    @PostMapping("/{documentId}/checkout")
    fun checkout(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        actor: Actor,
        expected: ExpectedVersion,
    ) = service.checkout(scopeId, documentId, actor, expected.value)

    @PostMapping("/{documentId}/cancel-checkout")
    fun cancelCheckout(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        actor: Actor,
        expected: ExpectedVersion,
    ) = service.cancelCheckout(scopeId, documentId, actor, expected.value)

    @PostMapping("/{documentId}/checkin")
    fun checkin(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestParam("file") file: MultipartFile,
        @RequestParam(required = false) note: String?,
    ) = service.checkin(scopeId, documentId, actor, expected.value, file, note)

    @GetMapping("/{documentId}/revisions")
    fun revisions(@PathVariable scopeId: String, @PathVariable documentId: String, actor: Actor) =
        service.revisions(scopeId, documentId, actor)

    @PostMapping("/{documentId}/revisions")
    @ResponseStatus(HttpStatus.CREATED)
    fun createRevision(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        actor: Actor,
        expected: ExpectedVersion,
        @RequestBody input: PdmRevisionCreate,
    ) = service.createRevision(scopeId, documentId, actor, expected.value, input)

    @GetMapping("/{documentId}/revisions/{revisionId}/content")
    fun download(
        @PathVariable scopeId: String,
        @PathVariable documentId: String,
        @PathVariable revisionId: String,
        actor: Actor,
    ): ResponseEntity<InputStreamResource> {
        val content = service.download(scopeId, documentId, revisionId, actor)
        val body = content.open()
        return ResponseEntity.ok()
            .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename(content.fileName, Charsets.UTF_8).build().toString())
            .contentType(MediaType.APPLICATION_OCTET_STREAM)
            .contentLength(body.size)
            .body(InputStreamResource(body.stream))
    }
}
