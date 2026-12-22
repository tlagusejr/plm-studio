CREATE TABLE pms_project (
    id VARCHAR(36) PRIMARY KEY,
    code VARCHAR(32) NOT NULL UNIQUE,
    name VARCHAR(200) NOT NULL,
    owner_id VARCHAR(36) NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    status VARCHAR(16) NOT NULL,
    current_seq INT NOT NULL,
    change_seq BIGINT NOT NULL,
    version BIGINT NOT NULL,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    FOREIGN KEY (owner_id) REFERENCES core_user(id)
);

CREATE TABLE pms_project_member (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL,
    user_id VARCHAR(36) NOT NULL,
    member_role VARCHAR(16) NOT NULL,
    version BIGINT NOT NULL,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    UNIQUE (project_id, user_id),
    FOREIGN KEY (project_id) REFERENCES pms_project(id),
    FOREIGN KEY (user_id) REFERENCES core_user(id)
);

CREATE TABLE pms_gate (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL,
    seq INT NOT NULL,
    stage VARCHAR(16) NOT NULL,
    due_date DATE NOT NULL,
    status VARCHAR(16) NOT NULL,
    active_request_id VARCHAR(36),
    passed_at DATETIME(6),
    baseline_id VARCHAR(36),
    version BIGINT NOT NULL,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    UNIQUE (project_id, seq),
    FOREIGN KEY (project_id) REFERENCES pms_project(id),
    FOREIGN KEY (active_request_id) REFERENCES core_approval_request(id),
    FOREIGN KEY (baseline_id) REFERENCES core_baseline(id),
    CHECK ((status = 'PASSED') = (baseline_id IS NOT NULL))
);

CREATE TABLE pms_gate_evidence (
    id VARCHAR(36) PRIMARY KEY,
    request_id VARCHAR(36) NOT NULL,
    deliverable_id VARCHAR(36) NOT NULL,
    revision_id VARCHAR(36) NOT NULL,
    UNIQUE (request_id, deliverable_id),
    FOREIGN KEY (request_id) REFERENCES core_approval_request(id),
    FOREIGN KEY (revision_id) REFERENCES core_revision(id)
);
