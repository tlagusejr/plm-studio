CREATE TABLE core_code_group (
    code          VARCHAR(64)  NOT NULL,
    name_ko       VARCHAR(120) NOT NULL,
    name_en       VARCHAR(120) NOT NULL,
    description   VARCHAR(500) NULL,
    system_locked BOOLEAN      NOT NULL,
    active        BOOLEAN      NOT NULL,
    version       BIGINT       NOT NULL,
    created_at    DATETIME(6)  NOT NULL,
    updated_at    DATETIME(6)  NOT NULL,
    CONSTRAINT pk_core_code_group PRIMARY KEY (code)
);

CREATE TABLE core_code_item (
    id         VARCHAR(36)   NOT NULL,
    group_code VARCHAR(64)   NOT NULL,
    code       VARCHAR(64)   NOT NULL,
    name_ko    VARCHAR(120)  NOT NULL,
    name_en    VARCHAR(120)  NOT NULL,
    sort_order INT           NOT NULL,
    extra_json VARCHAR(2000) NULL,
    active     BOOLEAN       NOT NULL,
    version    BIGINT        NOT NULL,
    created_at DATETIME(6)   NOT NULL,
    updated_at DATETIME(6)   NOT NULL,
    CONSTRAINT pk_core_code_item PRIMARY KEY (id),
    CONSTRAINT fk_core_code_item_group FOREIGN KEY (group_code) REFERENCES core_code_group (code),
    CONSTRAINT uq_core_code_item_group_code UNIQUE (group_code, code)
);

CREATE INDEX ix_core_code_item_group_active_sort ON core_code_item (group_code, active, sort_order);

-- 이미 등록된 그룹의 이름과 버전은 유지한다.
INSERT INTO core_code_group (code, name_ko, name_en, system_locked, active, version, created_at, updated_at)
SELECT seed.code, seed.name_ko, seed.name_en, TRUE, TRUE, 0, CURRENT_TIMESTAMP(6), CURRENT_TIMESTAMP(6)
FROM (
    SELECT 'PART_CATEGORY' AS code, '품목 분류' AS name_ko, 'Part category' AS name_en
    UNION ALL SELECT 'UNIT_OF_MEASURE', '측정 단위', 'Unit of measure'
    UNION ALL SELECT 'DOC_TYPE', '문서 유형', 'Document type'
    UNION ALL SELECT 'CHANGE_REASON', '변경 사유', 'Change reason'
) seed
LEFT JOIN core_code_group existing ON existing.code = seed.code
WHERE existing.code IS NULL;
