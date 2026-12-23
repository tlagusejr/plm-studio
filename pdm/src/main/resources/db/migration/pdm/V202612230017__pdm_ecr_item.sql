-- PDM ECR 대상(3-A). 이미 발행된 개정을 고정해 가리킨다. A의 테이블이 아니라 core_revision만 FK로 참조한다.
-- MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_ecr_item (
    id          VARCHAR(36) NOT NULL,
    ecr_id      VARCHAR(36) NOT NULL,
    sort_no     INT         NOT NULL,
    entity_type VARCHAR(64) NOT NULL,
    entity_id   VARCHAR(64) NOT NULL,
    revision_id VARCHAR(36) NOT NULL,
    version     BIGINT      NOT NULL,
    created_at  DATETIME(6) NOT NULL,
    updated_at  DATETIME(6) NOT NULL,
    CONSTRAINT pk_pdm_ecr_item PRIMARY KEY (id),
    CONSTRAINT uq_pdm_ecr_item UNIQUE (ecr_id, entity_type, entity_id),
    CONSTRAINT fk_pdm_ecr_item_ecr FOREIGN KEY (ecr_id) REFERENCES pdm_ecr (id),
    CONSTRAINT fk_pdm_ecr_item_revision FOREIGN KEY (revision_id) REFERENCES core_revision (id),
    CONSTRAINT ck_pdm_ecr_item_type CHECK (entity_type IN ('BOM', 'DOCUMENT', 'PART'))
);
CREATE INDEX ix_pdm_ecr_item_ecr ON pdm_ecr_item (ecr_id, sort_no);
