-- PDM 3-A: 품목 개정의 PDF 첨부. 파일을 새로 저장하지 않고 Vault 문서의 고정 개정과 그 파일·SHA-256을 가리킨다.
-- 해제는 이 행만 지우며 문서·개정·파일 메타는 남긴다. H2(MODE=MySQL)와 MySQL 8.0에서 같은 파일을 쓴다. MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_part_attachment (
    id                   VARCHAR(36) NOT NULL,
    part_revision_id     VARCHAR(36) NOT NULL,
    document_id          VARCHAR(36) NOT NULL,
    document_revision_id VARCHAR(36) NOT NULL,
    file_id              VARCHAR(36) NOT NULL,
    sha256               VARCHAR(64) NOT NULL,
    linked_by            VARCHAR(36) NOT NULL,
    version              BIGINT      NOT NULL,
    created_at           DATETIME(6) NOT NULL,
    updated_at           DATETIME(6) NOT NULL,
    CONSTRAINT pk_pdm_part_attachment PRIMARY KEY (id),
    CONSTRAINT uq_pdm_part_attachment_document UNIQUE (part_revision_id, document_id),
    CONSTRAINT fk_pdm_part_attachment_part_revision FOREIGN KEY (part_revision_id) REFERENCES pdm_part_revision (id),
    CONSTRAINT fk_pdm_part_attachment_document FOREIGN KEY (document_id) REFERENCES pdm_document (id),
    CONSTRAINT fk_pdm_part_attachment_revision FOREIGN KEY (document_revision_id) REFERENCES core_revision (id),
    CONSTRAINT fk_pdm_part_attachment_file FOREIGN KEY (file_id) REFERENCES core_file_meta (id),
    CONSTRAINT fk_pdm_part_attachment_user FOREIGN KEY (linked_by) REFERENCES core_user (id)
);
