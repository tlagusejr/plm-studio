-- PDM ECO 대상(B). A의 테이블이 아니라 core_revision만 FK로 참조한다.
-- MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_eco_item (
    id               VARCHAR(36) NOT NULL,
    eco_id           VARCHAR(36) NOT NULL,
    sort_no          INT         NOT NULL,
    entity_type      VARCHAR(64) NOT NULL,
    entity_id        VARCHAR(64) NOT NULL,
    from_revision_id VARCHAR(36) NULL,
    to_revision_id   VARCHAR(36) NOT NULL,
    version          BIGINT      NOT NULL,
    created_at       DATETIME(6) NOT NULL,
    updated_at       DATETIME(6) NOT NULL,
    CONSTRAINT pk_pdm_eco_item PRIMARY KEY (id),
    CONSTRAINT uq_pdm_eco_item UNIQUE (eco_id, entity_type, entity_id),
    CONSTRAINT fk_pdm_eco_item_eco FOREIGN KEY (eco_id) REFERENCES pdm_eco (id),
    CONSTRAINT fk_pdm_eco_item_from FOREIGN KEY (from_revision_id) REFERENCES core_revision (id),
    CONSTRAINT fk_pdm_eco_item_to FOREIGN KEY (to_revision_id) REFERENCES core_revision (id),
    CONSTRAINT ck_pdm_eco_item_type CHECK (entity_type IN ('BOM', 'DOCUMENT', 'PART'))
);
CREATE INDEX ix_pdm_eco_item_eco ON pdm_eco_item (eco_id, sort_no);
