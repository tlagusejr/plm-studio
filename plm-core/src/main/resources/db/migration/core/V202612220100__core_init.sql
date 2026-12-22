-- plm-core 초기 스키마. H2(MODE=MySQL)와 MySQL 8.0에서 같은 파일을 그대로 사용한다.
-- ID는 앱이 발급하는 UUID VARCHAR(36), 시각은 UTC DATETIME(6), enum은 VARCHAR로 저장한다.
-- 후속 마이그레이션(pms)이 FK로 참조하는 키: core_user.id, core_approval_request.id, core_revision.id, core_baseline.id

CREATE TABLE core_user (
    id           VARCHAR(36)  NOT NULL,
    login        VARCHAR(64)  NOT NULL,
    display_name VARCHAR(100) NOT NULL,
    system_role  VARCHAR(16)  NOT NULL,
    active       BOOLEAN      NOT NULL,
    version      BIGINT       NOT NULL,
    created_at   DATETIME(6)  NOT NULL,
    updated_at   DATETIME(6)  NOT NULL,
    CONSTRAINT pk_core_user PRIMARY KEY (id),
    CONSTRAINT uq_core_user_login UNIQUE (login),
    CONSTRAINT ck_core_user_role CHECK (system_role IN ('ADMIN', 'USER'))
);

-- pending_key는 PENDING 동안만 '모듈/유형/ID'를 갖고 종료 시 NULL이 된다.
-- 부분 인덱스 없이 "동일 대상의 대기 결재 1건"을 DB에서도 보장한다(NULL은 UNIQUE에서 중복 허용).
CREATE TABLE core_approval_request (
    id                  VARCHAR(36)  NOT NULL,
    subject_module      VARCHAR(32)  NOT NULL,
    subject_type        VARCHAR(64)  NOT NULL,
    subject_id          VARCHAR(64)  NOT NULL,
    subject_revision_id VARCHAR(64)  NULL,
    subject_title       VARCHAR(255) NOT NULL,
    scope_module        VARCHAR(32)  NOT NULL,
    scope_id            VARCHAR(64)  NOT NULL,
    requester_id        VARCHAR(36)  NOT NULL,
    status              VARCHAR(16)  NOT NULL,
    current_seq         INT          NOT NULL,
    pending_key         VARCHAR(170) NULL,
    submitted_at        DATETIME(6)  NOT NULL,
    completed_at        DATETIME(6)  NULL,
    version             BIGINT       NOT NULL,
    created_at          DATETIME(6)  NOT NULL,
    updated_at          DATETIME(6)  NOT NULL,
    CONSTRAINT pk_core_approval_request PRIMARY KEY (id),
    CONSTRAINT uq_core_approval_request_pending UNIQUE (pending_key),
    CONSTRAINT fk_core_approval_request_requester FOREIGN KEY (requester_id) REFERENCES core_user (id),
    CONSTRAINT ck_core_approval_request_status CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN')),
    CONSTRAINT ck_core_approval_request_seq CHECK (current_seq > 0)
);
CREATE INDEX ix_core_approval_request_requester ON core_approval_request (requester_id, submitted_at);
CREATE INDEX ix_core_approval_request_scope ON core_approval_request (scope_module, scope_id, status);
CREATE INDEX ix_core_approval_request_subject ON core_approval_request (subject_module, subject_type, subject_id);

CREATE TABLE core_approval_step (
    id          VARCHAR(36)   NOT NULL,
    request_id  VARCHAR(36)   NOT NULL,
    seq         INT           NOT NULL,
    approver_id VARCHAR(36)   NOT NULL,
    status      VARCHAR(16)   NOT NULL,
    comment     VARCHAR(1000) NULL,
    decided_at  DATETIME(6)   NULL,
    version     BIGINT        NOT NULL,
    created_at  DATETIME(6)   NOT NULL,
    updated_at  DATETIME(6)   NOT NULL,
    CONSTRAINT pk_core_approval_step PRIMARY KEY (id),
    CONSTRAINT uq_core_approval_step_seq UNIQUE (request_id, seq),
    CONSTRAINT fk_core_approval_step_request FOREIGN KEY (request_id) REFERENCES core_approval_request (id),
    CONSTRAINT fk_core_approval_step_approver FOREIGN KEY (approver_id) REFERENCES core_user (id),
    CONSTRAINT ck_core_approval_step_status CHECK (status IN ('WAITING', 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
    CONSTRAINT ck_core_approval_step_seq CHECK (seq > 0)
);
CREATE INDEX ix_core_approval_step_approver ON core_approval_step (approver_id, status);

-- sequence_no는 소유 객체별 생성 순번이다. 라벨 문자열 정렬로 최신본을 추측하지 않기 위해 둔다.
CREATE TABLE core_revision (
    id              VARCHAR(36)   NOT NULL,
    owner_module    VARCHAR(32)   NOT NULL,
    owner_type      VARCHAR(64)   NOT NULL,
    owner_id        VARCHAR(64)   NOT NULL,
    revision_label  VARCHAR(32)   NOT NULL,
    iteration       INT           DEFAULT 1 NOT NULL,
    sequence_no     INT           NOT NULL,
    lifecycle_state VARCHAR(24)   NOT NULL,
    created_by      VARCHAR(36)   NOT NULL,
    note            VARCHAR(1000) NULL,
    version         BIGINT        NOT NULL,
    created_at      DATETIME(6)   NOT NULL,
    updated_at      DATETIME(6)   NOT NULL,
    CONSTRAINT pk_core_revision PRIMARY KEY (id),
    CONSTRAINT uq_core_revision_label UNIQUE (owner_module, owner_type, owner_id, revision_label, iteration),
    CONSTRAINT uq_core_revision_sequence UNIQUE (owner_module, owner_type, owner_id, sequence_no),
    CONSTRAINT uq_core_revision_owner UNIQUE (id, owner_module, owner_type, owner_id),
    CONSTRAINT fk_core_revision_created_by FOREIGN KEY (created_by) REFERENCES core_user (id),
    CONSTRAINT ck_core_revision_iteration CHECK (iteration > 0),
    CONSTRAINT ck_core_revision_state CHECK (lifecycle_state IN ('IN_WORK', 'IN_REVIEW', 'RELEASED', 'REJECTED', 'OBSOLETE'))
);

-- mime_type, storage_key는 부록 A의 예약 슬롯이다(NULL 허용).
CREATE TABLE core_file_meta (
    id          VARCHAR(36)  NOT NULL,
    revision_id VARCHAR(36)  NOT NULL,
    file_name   VARCHAR(255) NOT NULL,
    size_bytes  BIGINT       NOT NULL,
    sha256      VARCHAR(64)  NOT NULL,
    mime_type   VARCHAR(128) NULL,
    storage_key VARCHAR(512) NULL,
    version     BIGINT       NOT NULL,
    created_at  DATETIME(6)  NOT NULL,
    updated_at  DATETIME(6)  NOT NULL,
    CONSTRAINT pk_core_file_meta PRIMARY KEY (id),
    CONSTRAINT fk_core_file_meta_revision FOREIGN KEY (revision_id) REFERENCES core_revision (id),
    CONSTRAINT ck_core_file_meta_size CHECK (size_bytes >= 0)
);
CREATE INDEX ix_core_file_meta_revision ON core_file_meta (revision_id);

-- 불변 테이블: version/updated_at 열이 없다.
CREATE TABLE core_baseline (
    id           VARCHAR(36)  NOT NULL,
    scope_module VARCHAR(32)  NOT NULL,
    scope_id     VARCHAR(64)  NOT NULL,
    label        VARCHAR(128) NOT NULL,
    created_by   VARCHAR(36)  NOT NULL,
    created_at   DATETIME(6)  NOT NULL,
    CONSTRAINT pk_core_baseline PRIMARY KEY (id),
    CONSTRAINT uq_core_baseline_label UNIQUE (scope_module, scope_id, label),
    CONSTRAINT fk_core_baseline_created_by FOREIGN KEY (created_by) REFERENCES core_user (id)
);

-- (revision_id, 객체) 복합 FK가 스냅샷 객체와 리비전 소유자의 일치를 DB에서도 강제한다.
CREATE TABLE core_baseline_item (
    baseline_id   VARCHAR(36) NOT NULL,
    object_module VARCHAR(32) NOT NULL,
    object_type   VARCHAR(64) NOT NULL,
    object_id     VARCHAR(64) NOT NULL,
    revision_id   VARCHAR(36) NOT NULL,
    CONSTRAINT pk_core_baseline_item PRIMARY KEY (baseline_id, object_module, object_type, object_id),
    CONSTRAINT fk_core_baseline_item_baseline FOREIGN KEY (baseline_id) REFERENCES core_baseline (id),
    CONSTRAINT fk_core_baseline_item_revision FOREIGN KEY (revision_id, object_module, object_type, object_id)
        REFERENCES core_revision (id, owner_module, owner_type, owner_id)
);

CREATE TABLE core_module_link (
    id                 VARCHAR(36) NOT NULL,
    source_module      VARCHAR(32) NOT NULL,
    source_type        VARCHAR(64) NOT NULL,
    source_id          VARCHAR(64) NOT NULL,
    relation           VARCHAR(32) NOT NULL,
    target_module      VARCHAR(32) NOT NULL,
    target_type        VARCHAR(64) NOT NULL,
    target_id          VARCHAR(64) NOT NULL,
    pin_policy         VARCHAR(16) NOT NULL,
    target_revision_id VARCHAR(64) NULL,
    version            BIGINT      NOT NULL,
    created_at         DATETIME(6) NOT NULL,
    updated_at         DATETIME(6) NOT NULL,
    CONSTRAINT pk_core_module_link PRIMARY KEY (id),
    CONSTRAINT uq_core_module_link UNIQUE (source_module, source_type, source_id, relation, target_module, target_type, target_id),
    CONSTRAINT ck_core_module_link_pin CHECK (
        (pin_policy = 'LATEST' AND target_revision_id IS NULL)
        OR (pin_policy = 'PINNED' AND target_revision_id IS NOT NULL)
    )
);
CREATE INDEX ix_core_module_link_target ON core_module_link (target_module, target_type, target_id);

-- 불변 테이블. actor/scope/subject는 구성 필드로만 남기고 FK를 두지 않는다.
CREATE TABLE core_audit_log (
    id                  VARCHAR(36)   NOT NULL,
    actor_id            VARCHAR(36)   NOT NULL,
    scope_module        VARCHAR(32)   NOT NULL,
    scope_id            VARCHAR(64)   NOT NULL,
    subject_module      VARCHAR(32)   NOT NULL,
    subject_type        VARCHAR(64)   NOT NULL,
    subject_id          VARCHAR(64)   NOT NULL,
    subject_revision_id VARCHAR(64)   NULL,
    action              VARCHAR(64)   NOT NULL,
    before_state        VARCHAR(1000) NULL,
    after_state         VARCHAR(1000) NULL,
    trace_id            VARCHAR(64)   NULL,
    occurred_at         DATETIME(6)   NOT NULL,
    CONSTRAINT pk_core_audit_log PRIMARY KEY (id)
);
CREATE INDEX ix_core_audit_log_scope ON core_audit_log (scope_module, scope_id, occurred_at);
