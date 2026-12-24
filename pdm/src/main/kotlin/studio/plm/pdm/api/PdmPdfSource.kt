package studio.plm.pdm.api

import java.io.InputStream

/** Vault 문서의 고정 개정 하나와 그 파일. 저장 키와 경로는 담지 않는다. */
data class PdmDocumentFile(
    val documentId: String,
    val documentNumber: String,
    val documentTitle: String,
    val revision: PdmRevisionView,
    /** 파일 메타 ID. */
    val fileId: String,
    val file: DocumentFileView,
)

/** 확인을 마친 파일 본문. 메모리에 올리지 않고 [stream]에서 [size]바이트를 읽는다. 받은 쪽이 [stream]을 닫는다. */
class PdmFileBody(val size: Long, val stream: InputStream)

/** PDF 본문. [open]이 파일을 한 번 열어 형식과 해시를 확인하고 그 파일을 그대로 돌려준다. */
class PdmPdfContent(val source: PdmDocumentFile, val open: () -> PdmFileBody)

/**
 * 품목(A)이 Vault(B) 문서를 PDF 첨부로 읽는 포트. 구현은 `pdm.vault`다.
 *
 * 권한은 확인하지 않는다. 호출자가 범위 읽기·쓰기 권한을 먼저 확인하고, 구현은 [scopeId] 밖의 문서를 돌려주지 않는다.
 */
interface PdmPdfSource {
    /**
     * 문서 개정 ID → 그 파일. 범위 밖이거나 문서 개정이 아니거나 파일이 없는 개정, 표준 표기가 아닌 ID는 결과에서 뺀다.
     * 저장소가 꺼져 있어도 조회한다.
     */
    fun findAll(scopeId: String, documentRevisionIds: Set<String>): Map<String, PdmDocumentFile>

    /** 저장소가 꺼져 있으면 404다. */
    fun requireAvailable()

    /**
     * 고정 개정의 본문을 읽는다. 저장소가 꺼져 있거나, 그 범위·문서의 개정이 아니면 404다.
     * `.pdf` 이름, 허용한 MIME, 기록한 크기 상한을 만족하지 않으면 400이다.
     *
     * 저장 파일은 [PdmPdfContent.open]이 확인한다. 파일이 없으면 404, 크기 상한이나 `%PDF-` 시작을 만족하지 않으면 400,
     * 기록한 해시와 다르면 내부 오류다. 악성 코드 검사는 하지 않는다.
     */
    fun readPdf(scopeId: String, documentId: String, documentRevisionId: String): PdmPdfContent
}
