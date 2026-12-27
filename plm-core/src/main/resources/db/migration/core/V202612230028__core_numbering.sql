-- scope_id는 PDM 범위를 가리키지만 core가 pdm을 알지 못하므로 FK를 걸지 않는다. NULL은 전역 규칙이다.
-- active_key는 활성일 때만 '{target_type}/{scope_id 또는 *}'이다. UNIQUE가 대상·범위마다 활성 규칙 1건을 보장한다.
CREATE TABLE core_numbering_rule (
    id               VARCHAR(36) NOT NULL,
    target_type      VARCHAR(32) NOT NULL,
    scope_id         VARCHAR(36) NULL,
    prefix           VARCHAR(20) NOT NULL,
    date_pattern     VARCHAR(16) NOT NULL,
    seq_digits       INT         NOT NULL,
    start_value      BIGINT      NOT NULL DEFAULT 1,
    number_separator VARCHAR(1)  NOT NULL,
    active           BOOLEAN     NOT NULL,
    active_key       VARCHAR(80) NULL,
    version          BIGINT      NOT NULL,
    created_at       DATETIME(6) NOT NULL,
    updated_at       DATETIME(6) NOT NULL,
    CONSTRAINT pk_core_numbering_rule PRIMARY KEY (id),
    CONSTRAINT uq_core_numbering_rule_active UNIQUE (active_key)
);

CREATE TABLE core_numbering_sequence (
    rule_id    VARCHAR(36) NOT NULL,
    period_key VARCHAR(16) NOT NULL,
    next_value BIGINT      NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    CONSTRAINT pk_core_numbering_sequence PRIMARY KEY (rule_id, period_key),
    CONSTRAINT fk_core_numbering_sequence_rule FOREIGN KEY (rule_id) REFERENCES core_numbering_rule (id)
);
