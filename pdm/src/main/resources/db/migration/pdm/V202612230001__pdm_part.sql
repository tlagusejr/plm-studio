-- PDM A: 품목 마스터(E). H2(MODE=MySQL)와 MySQL 8.0에서 같은 파일을 쓴다. MySQL 8.0 실런타임은 미검증이다.
-- docs/pdm/bom-schema-contract.sql의 pdm_part와 같은 테이블·열·제약·인덱스를 만든다.
CREATE TABLE pdm_part (
    id         VARCHAR(36) NOT NULL,
    scope_id   VARCHAR(36) NOT NULL,
    number     VARCHAR(64) NOT NULL,
    owner_id   VARCHAR(36) NOT NULL,
    version    BIGINT      NOT NULL,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    CONSTRAINT pk_pdm_part PRIMARY KEY (id),
    CONSTRAINT uq_pdm_part_number UNIQUE (scope_id, number),
    CONSTRAINT fk_pdm_part_scope FOREIGN KEY (scope_id) REFERENCES pdm_scope (id),
    CONSTRAINT fk_pdm_part_owner FOREIGN KEY (owner_id) REFERENCES core_user (id)
);
