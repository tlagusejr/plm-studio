-- PDM 공통(Wave 1): 접근 범위와 멤버. H2(MODE=MySQL)와 MySQL 8.0에서 같은 파일을 쓴다. MySQL 8.0 실런타임은 미검증이다.
-- PMS 테이블을 참조하지 않는다. 범위 버전은 pdm_scope.version이며 쓰기 한 번에 1씩 오른다.
CREATE TABLE pdm_scope (
    id         VARCHAR(36)  NOT NULL,
    code       VARCHAR(64)  NOT NULL,
    name       VARCHAR(200) NOT NULL,
    owner_id   VARCHAR(36)  NOT NULL,
    change_seq BIGINT       NOT NULL,
    version    BIGINT       NOT NULL,
    created_at DATETIME(6)  NOT NULL,
    updated_at DATETIME(6)  NOT NULL,
    CONSTRAINT pk_pdm_scope PRIMARY KEY (id),
    CONSTRAINT uq_pdm_scope_code UNIQUE (code),
    CONSTRAINT fk_pdm_scope_owner FOREIGN KEY (owner_id) REFERENCES core_user (id)
);

CREATE TABLE pdm_scope_member (
    id          VARCHAR(36) NOT NULL,
    scope_id    VARCHAR(36) NOT NULL,
    user_id     VARCHAR(36) NOT NULL,
    member_role VARCHAR(16) NOT NULL,
    version     BIGINT      NOT NULL,
    created_at  DATETIME(6) NOT NULL,
    updated_at  DATETIME(6) NOT NULL,
    CONSTRAINT pk_pdm_scope_member PRIMARY KEY (id),
    CONSTRAINT uq_pdm_scope_member UNIQUE (scope_id, user_id),
    CONSTRAINT fk_pdm_scope_member_scope FOREIGN KEY (scope_id) REFERENCES pdm_scope (id),
    CONSTRAINT fk_pdm_scope_member_user FOREIGN KEY (user_id) REFERENCES core_user (id),
    CONSTRAINT ck_pdm_scope_member_role CHECK (member_role IN ('MANAGER', 'EDITOR', 'APPROVER', 'VIEWER'))
);
CREATE INDEX ix_pdm_scope_member_user ON pdm_scope_member (user_id, scope_id);
