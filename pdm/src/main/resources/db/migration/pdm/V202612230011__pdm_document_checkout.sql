-- PDM 문서 배타 체크아웃(B). 문서당 한 행만 허용한다(PK document_id).
-- MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_document_checkout (
    document_id      VARCHAR(36) NOT NULL,
    user_id          VARCHAR(36) NOT NULL,
    checked_out_at   DATETIME(6) NOT NULL,
    base_revision_id VARCHAR(36) NOT NULL,
    CONSTRAINT pk_pdm_document_checkout PRIMARY KEY (document_id),
    CONSTRAINT fk_pdm_document_checkout_document FOREIGN KEY (document_id) REFERENCES pdm_document (id),
    CONSTRAINT fk_pdm_document_checkout_user FOREIGN KEY (user_id) REFERENCES core_user (id),
    CONSTRAINT fk_pdm_document_checkout_revision FOREIGN KEY (base_revision_id) REFERENCES core_revision (id)
);
CREATE INDEX ix_pdm_document_checkout_user ON pdm_document_checkout (user_id, document_id);
