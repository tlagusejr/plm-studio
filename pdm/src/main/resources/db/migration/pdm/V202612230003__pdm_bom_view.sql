-- PDM A: BOM 뷰(루트 품목 + 용도). usage_code의 CHECK는 추후 MBOM 확장을 미리 허용한다. 현재 서비스는 EBOM만 만든다.
CREATE TABLE pdm_bom_view (
    id           VARCHAR(36) NOT NULL,
    scope_id     VARCHAR(36) NOT NULL,
    root_part_id VARCHAR(36) NOT NULL,
    usage_code   VARCHAR(16) NOT NULL,
    owner_id     VARCHAR(36) NOT NULL,
    version      BIGINT      NOT NULL,
    created_at   DATETIME(6) NOT NULL,
    updated_at   DATETIME(6) NOT NULL,
    CONSTRAINT pk_pdm_bom_view PRIMARY KEY (id),
    CONSTRAINT uq_pdm_bom_view_root UNIQUE (root_part_id, usage_code),
    CONSTRAINT uq_pdm_bom_view_part UNIQUE (id, root_part_id),
    CONSTRAINT fk_pdm_bom_view_scope FOREIGN KEY (scope_id) REFERENCES pdm_scope (id),
    CONSTRAINT fk_pdm_bom_view_part FOREIGN KEY (root_part_id) REFERENCES pdm_part (id),
    CONSTRAINT fk_pdm_bom_view_owner FOREIGN KEY (owner_id) REFERENCES core_user (id),
    CONSTRAINT ck_pdm_bom_view_usage CHECK (usage_code IN ('EBOM', 'MBOM'))
);
