-- PDM ECO(B). 번호는 범위 안에서 유일하고 ECN 접두사 ECN-을 더해도 64자를 넘지 않도록 60자까지다.
-- MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_eco (
    id               VARCHAR(36)  NOT NULL,
    scope_id         VARCHAR(36)  NOT NULL,
    number           VARCHAR(64)  NOT NULL,
    title            VARCHAR(255) NOT NULL,
    reason           VARCHAR(1000) NULL,
    owner_id         VARCHAR(36)  NOT NULL,
    status           VARCHAR(16)  NOT NULL,
    last_approval_id VARCHAR(36)  NULL,
    version          BIGINT       NOT NULL,
    created_at       DATETIME(6)  NOT NULL,
    updated_at       DATETIME(6)  NOT NULL,
    CONSTRAINT pk_pdm_eco PRIMARY KEY (id),
    CONSTRAINT uq_pdm_eco_number UNIQUE (scope_id, number),
    CONSTRAINT fk_pdm_eco_scope FOREIGN KEY (scope_id) REFERENCES pdm_scope (id),
    CONSTRAINT fk_pdm_eco_owner FOREIGN KEY (owner_id) REFERENCES core_user (id),
    CONSTRAINT fk_pdm_eco_approval FOREIGN KEY (last_approval_id) REFERENCES core_approval_request (id),
    CONSTRAINT ck_pdm_eco_status CHECK (status IN ('DRAFT', 'IN_REVIEW', 'RELEASED')),
    CONSTRAINT ck_pdm_eco_number CHECK (CHAR_LENGTH(number) <= 60)
);
CREATE INDEX ix_pdm_eco_scope ON pdm_eco (scope_id, number);
