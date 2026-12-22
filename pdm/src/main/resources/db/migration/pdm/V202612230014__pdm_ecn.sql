-- PDM ECN(B). ECO당 정확히 한 건만 기록한다(UNIQUE eco_id). 발행 뒤 바꾸지 않는다.
-- MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_ecn (
    id         VARCHAR(36)  NOT NULL,
    scope_id   VARCHAR(36)  NOT NULL,
    eco_id     VARCHAR(36)  NOT NULL,
    number     VARCHAR(64)  NOT NULL,
    title      VARCHAR(255) NOT NULL,
    issued_by  VARCHAR(36)  NOT NULL,
    issued_at  DATETIME(6)  NOT NULL,
    version    BIGINT       NOT NULL,
    created_at DATETIME(6)  NOT NULL,
    updated_at DATETIME(6)  NOT NULL,
    CONSTRAINT pk_pdm_ecn PRIMARY KEY (id),
    CONSTRAINT uq_pdm_ecn_eco UNIQUE (eco_id),
    CONSTRAINT uq_pdm_ecn_number UNIQUE (scope_id, number),
    CONSTRAINT fk_pdm_ecn_scope FOREIGN KEY (scope_id) REFERENCES pdm_scope (id),
    CONSTRAINT fk_pdm_ecn_eco FOREIGN KEY (eco_id) REFERENCES pdm_eco (id),
    CONSTRAINT fk_pdm_ecn_user FOREIGN KEY (issued_by) REFERENCES core_user (id)
);
CREATE INDEX ix_pdm_ecn_scope ON pdm_ecn (scope_id, number);
