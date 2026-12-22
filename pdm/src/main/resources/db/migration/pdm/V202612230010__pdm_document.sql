-- PDM 문서 마스터(B). 개정 번호·상태·작성자는 core_revision에만 둔다. H2(MODE=MySQL)와 MySQL 8.0에서 같은 파일을 쓴다.
-- MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_document (
    id         VARCHAR(36)  NOT NULL,
    scope_id   VARCHAR(36)  NOT NULL,
    number     VARCHAR(64)  NOT NULL,
    title      VARCHAR(255) NOT NULL,
    owner_id   VARCHAR(36)  NOT NULL,
    version    BIGINT       NOT NULL,
    created_at DATETIME(6)  NOT NULL,
    updated_at DATETIME(6)  NOT NULL,
    CONSTRAINT pk_pdm_document PRIMARY KEY (id),
    CONSTRAINT uq_pdm_document_number UNIQUE (scope_id, number),
    CONSTRAINT fk_pdm_document_scope FOREIGN KEY (scope_id) REFERENCES pdm_scope (id),
    CONSTRAINT fk_pdm_document_owner FOREIGN KEY (owner_id) REFERENCES core_user (id)
);
CREATE INDEX ix_pdm_document_scope ON pdm_document (scope_id, number);
