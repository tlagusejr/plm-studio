-- EBOM 저장 계약(기준 DDL). 마이그레이션이 아니며 Flyway가 읽지 않는다.
-- A는 V202612230001~09에 같은 테이블·열·제약·인덱스를 만들고 필요한 열만 더한다. 이름과 제약을 빼거나 완화하지 않는다.
-- PdmBomSchemaContractTest가 H2에서 이 파일과 bom-mbom-extension.sql을 실행한다. MySQL 8.0 실런타임은 미검증이다.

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

-- id는 core_revision.id와 같다. 번호·상태·작성자는 core_revision만 가진다.
CREATE TABLE pdm_part_revision (
    id          VARCHAR(36)   NOT NULL,
    part_id     VARCHAR(36)   NOT NULL,
    name        VARCHAR(200)  NOT NULL,
    description VARCHAR(2000) NULL,
    unit        VARCHAR(16)   NOT NULL,
    version     BIGINT        NOT NULL,
    created_at  DATETIME(6)   NOT NULL,
    updated_at  DATETIME(6)   NOT NULL,
    CONSTRAINT pk_pdm_part_revision PRIMARY KEY (id),
    CONSTRAINT uq_pdm_part_revision_part UNIQUE (id, part_id),
    CONSTRAINT fk_pdm_part_revision_core FOREIGN KEY (id) REFERENCES core_revision (id),
    CONSTRAINT fk_pdm_part_revision_part FOREIGN KEY (part_id) REFERENCES pdm_part (id)
);

-- usage_code의 CHECK는 MBOM을 미리 허용한다. 고정된 SQL을 고치지 않고 확장하기 위해서이며 현재 서비스는 EBOM만 만든다.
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

-- id는 core_revision.id와 같다. 고정한 루트 개정은 반드시 뷰의 루트 품목 소속이다.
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
