-- Wave 2 W3: 산출물 슬롯·리비전 참조와 이슈/리스크 티켓.
-- H2(MODE=MySQL)와 MySQL 8.0에서 같은 파일을 그대로 사용한다.
-- FK 대상: pms_project(W2 V202612220200), pms_gate(W2 V202612220200), core_user/core_revision/core_approval_request(W1 V202612220100).

CREATE TABLE pms_deliverable (
    id                  VARCHAR(36)  NOT NULL,
    project_id          VARCHAR(36)  NOT NULL,
    gate_id             VARCHAR(36)  NOT NULL,
    title               VARCHAR(200) NOT NULL,
    owner_id            VARCHAR(36)  NOT NULL,
    required            BOOLEAN      NOT NULL,
    current_revision_id VARCHAR(36)  NULL,
    active_request_id   VARCHAR(36)  NULL,
    version             BIGINT       NOT NULL,
    created_at          DATETIME(6)  NOT NULL,
    updated_at          DATETIME(6)  NOT NULL,
    CONSTRAINT pk_pms_deliverable PRIMARY KEY (id),
    CONSTRAINT fk_pms_deliverable_project FOREIGN KEY (project_id) REFERENCES pms_project (id),
    CONSTRAINT fk_pms_deliverable_gate FOREIGN KEY (gate_id) REFERENCES pms_gate (id),
    CONSTRAINT fk_pms_deliverable_owner FOREIGN KEY (owner_id) REFERENCES core_user (id),
    CONSTRAINT fk_pms_deliverable_revision FOREIGN KEY (current_revision_id) REFERENCES core_revision (id),
    CONSTRAINT fk_pms_deliverable_request FOREIGN KEY (active_request_id) REFERENCES core_approval_request (id)
);
CREATE INDEX ix_pms_deliverable_gate_required ON pms_deliverable (gate_id, required);
CREATE INDEX ix_pms_deliverable_project_gate ON pms_deliverable (project_id, gate_id);

CREATE TABLE pms_ticket (
    id          VARCHAR(36)   NOT NULL,
    project_id  VARCHAR(36)   NOT NULL,
    gate_id     VARCHAR(36)   NULL,
    kind        VARCHAR(16)   NOT NULL,
    title       VARCHAR(200)  NOT NULL,
    description VARCHAR(2000) NULL,
    owner_id    VARCHAR(36)   NOT NULL,
    severity    VARCHAR(16)   NOT NULL,
    probability INT           NULL,
    impact      INT           NULL,
    due_date    DATE          NOT NULL,
    blocking    BOOLEAN       NOT NULL,
    status      VARCHAR(24)   NOT NULL,
    version     BIGINT        NOT NULL,
    created_at  DATETIME(6)   NOT NULL,
    updated_at  DATETIME(6)   NOT NULL,
    CONSTRAINT pk_pms_ticket PRIMARY KEY (id),
    CONSTRAINT fk_pms_ticket_project FOREIGN KEY (project_id) REFERENCES pms_project (id),
    CONSTRAINT fk_pms_ticket_gate FOREIGN KEY (gate_id) REFERENCES pms_gate (id),
    CONSTRAINT fk_pms_ticket_owner FOREIGN KEY (owner_id) REFERENCES core_user (id),
    CONSTRAINT ck_pms_ticket_kind CHECK (kind IN ('ISSUE', 'RISK')),
    CONSTRAINT ck_pms_ticket_severity CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH')),
    CONSTRAINT ck_pms_ticket_status CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')),
    CONSTRAINT ck_pms_ticket_risk CHECK (
        (kind = 'RISK' AND probability IS NOT NULL AND impact IS NOT NULL AND probability BETWEEN 1 AND 5 AND impact BETWEEN 1 AND 5)
        OR (kind = 'ISSUE' AND probability IS NULL AND impact IS NULL)
    )
);
CREATE INDEX ix_pms_ticket_project_status_blocking ON pms_ticket (project_id, status, blocking, gate_id);
