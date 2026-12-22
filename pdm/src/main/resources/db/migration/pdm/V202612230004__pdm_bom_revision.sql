-- PDM A: BOM 개정. id는 core_revision.id와 같고 고정한 루트 품목 개정은 반드시 뷰의 루트 품목 소속이다.
CREATE TABLE pdm_bom_revision (
    id                    VARCHAR(36) NOT NULL,
    bom_id                VARCHAR(36) NOT NULL,
    root_part_id          VARCHAR(36) NOT NULL,
    root_part_revision_id VARCHAR(36) NOT NULL,
    version               BIGINT      NOT NULL,
    created_at            DATETIME(6) NOT NULL,
    updated_at            DATETIME(6) NOT NULL,
    CONSTRAINT pk_pdm_bom_revision PRIMARY KEY (id),
    CONSTRAINT uq_pdm_bom_revision_root UNIQUE (id, root_part_revision_id),
    CONSTRAINT fk_pdm_bom_revision_core FOREIGN KEY (id) REFERENCES core_revision (id),
    CONSTRAINT fk_pdm_bom_revision_view FOREIGN KEY (bom_id, root_part_id) REFERENCES pdm_bom_view (id, root_part_id),
    CONSTRAINT fk_pdm_bom_revision_part FOREIGN KEY (root_part_revision_id, root_part_id) REFERENCES pdm_part_revision (id, part_id)
);
