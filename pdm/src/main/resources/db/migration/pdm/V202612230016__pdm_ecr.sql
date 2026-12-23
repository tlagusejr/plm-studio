-- PDM ECR(3-A). "왜 바꾸는가"의 요청이며 개정의 수명주기를 바꾸지 않는다. draft_revision은 반려·회수마다 1씩 오른다.
-- eco_id는 승인된 ECR에만 연결하며 ECR과 ECO는 1:1이다. MySQL 8.0 실런타임은 미검증이다.
CREATE TABLE pdm_ecr (
    id               VARCHAR(36)   NOT NULL,
    scope_id         VARCHAR(36)   NOT NULL,
    number           VARCHAR(64)   NOT NULL,
    title            VARCHAR(255)  NOT NULL,
    reason           VARCHAR(1000) NOT NULL,
    owner_id         VARCHAR(36)   NOT NULL,
    status           VARCHAR(16)   NOT NULL,
    draft_revision   INT           NOT NULL,
    last_approval_id VARCHAR(36)   NULL,
    eco_id           VARCHAR(36)   NULL,
    version          BIGINT        NOT NULL,
    created_at       DATETIME(6)   NOT NULL,
    updated_at       DATETIME(6)   NOT NULL,
    CONSTRAINT pk_pdm_ecr PRIMARY KEY (id),
    CONSTRAINT uq_pdm_ecr_number UNIQUE (scope_id, number),
    CONSTRAINT uq_pdm_ecr_eco UNIQUE (eco_id),
    CONSTRAINT fk_pdm_ecr_scope FOREIGN KEY (scope_id) REFERENCES pdm_scope (id),
    CONSTRAINT fk_pdm_ecr_owner FOREIGN KEY (owner_id) REFERENCES core_user (id),
    CONSTRAINT fk_pdm_ecr_approval FOREIGN KEY (last_approval_id) REFERENCES core_approval_request (id),
    CONSTRAINT fk_pdm_ecr_eco FOREIGN KEY (eco_id) REFERENCES pdm_eco (id),
    CONSTRAINT ck_pdm_ecr_status CHECK (status IN ('DRAFT', 'IN_REVIEW', 'APPROVED')),
    CONSTRAINT ck_pdm_ecr_draft_revision CHECK (draft_revision >= 1),
    CONSTRAINT ck_pdm_ecr_link CHECK (eco_id IS NULL OR status = 'APPROVED')
);
