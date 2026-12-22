-- PDM A: BOM 라인. line_key는 개정을 넘어 유지되는 불변 계보 키다.
-- (child_bom_revision_id, child_part_revision_id) FK가 하위 BOM의 루트 개정과 자품목 개정의 일치를 DB에서도 강제한다.
CREATE TABLE pdm_bom_line (
    id                     VARCHAR(36)    NOT NULL,
    bom_revision_id        VARCHAR(36)    NOT NULL,
    line_key               VARCHAR(36)    NOT NULL,
    sort_no                INT            NOT NULL,
    child_part_id          VARCHAR(36)    NOT NULL,
    child_part_revision_id VARCHAR(36)    NOT NULL,
    child_bom_revision_id  VARCHAR(36)    NULL,
    quantity               DECIMAL(18, 6) NOT NULL,
    unit                   VARCHAR(16)    NOT NULL,
    note                   VARCHAR(1000)  NULL,
    version                BIGINT         NOT NULL,
    created_at             DATETIME(6)    NOT NULL,
    updated_at             DATETIME(6)    NOT NULL,
    CONSTRAINT pk_pdm_bom_line PRIMARY KEY (id),
    CONSTRAINT uq_pdm_bom_line_key UNIQUE (bom_revision_id, line_key),
    CONSTRAINT fk_pdm_bom_line_revision FOREIGN KEY (bom_revision_id) REFERENCES pdm_bom_revision (id),
    CONSTRAINT fk_pdm_bom_line_child FOREIGN KEY (child_part_revision_id, child_part_id) REFERENCES pdm_part_revision (id, part_id),
    CONSTRAINT fk_pdm_bom_line_child_bom FOREIGN KEY (child_bom_revision_id, child_part_revision_id)
        REFERENCES pdm_bom_revision (id, root_part_revision_id),
    CONSTRAINT ck_pdm_bom_line_quantity CHECK (quantity > 0)
);
-- 역방향 조회.
CREATE INDEX ix_pdm_bom_line_child_part ON pdm_bom_line (child_part_id);
CREATE INDEX ix_pdm_bom_line_child_revision ON pdm_bom_line (child_part_revision_id, bom_revision_id);
CREATE INDEX ix_pdm_bom_line_child_bom ON pdm_bom_line (child_bom_revision_id, bom_revision_id);
