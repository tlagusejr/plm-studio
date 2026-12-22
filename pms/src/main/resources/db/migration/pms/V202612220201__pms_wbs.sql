CREATE TABLE pms_task (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL,
    parent_id VARCHAR(36),
    title VARCHAR(200) NOT NULL,
    sort_no INT NOT NULL,
    assignee_id VARCHAR(36),
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    weight DECIMAL(10,2) NOT NULL,
    -- Hundredths of a percent. Groups have no stored progress.
    progress INT,
    version BIGINT NOT NULL,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    FOREIGN KEY (project_id) REFERENCES pms_project(id),
    FOREIGN KEY (parent_id) REFERENCES pms_task(id),
    FOREIGN KEY (assignee_id) REFERENCES core_user(id),
    CHECK (progress BETWEEN 0 AND 10000),
    CHECK (weight > 0)
);
CREATE INDEX ix_task_siblings ON pms_task(project_id, parent_id, sort_no);

CREATE TABLE pms_task_fs (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL,
    predecessor_id VARCHAR(36) NOT NULL,
    successor_id VARCHAR(36) NOT NULL,
    UNIQUE (project_id, predecessor_id, successor_id),
    FOREIGN KEY (project_id) REFERENCES pms_project(id),
    FOREIGN KEY (predecessor_id) REFERENCES pms_task(id),
    FOREIGN KEY (successor_id) REFERENCES pms_task(id)
);
