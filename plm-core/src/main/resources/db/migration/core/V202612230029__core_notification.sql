CREATE TABLE core_notification (
    id            VARCHAR(36)   NOT NULL,
    recipient_id  VARCHAR(36)   NOT NULL,
    event_key     VARCHAR(200)  NOT NULL,
    category      VARCHAR(32)   NOT NULL,
    title         VARCHAR(200)  NOT NULL,
    message       VARCHAR(1000) NOT NULL,
    target_module VARCHAR(32)   NOT NULL,
    target_type   VARCHAR(64)   NOT NULL,
    target_id     VARCHAR(64)   NOT NULL,
    scope_id      VARCHAR(64)   NOT NULL,
    read_at       DATETIME(6)   NULL,
    created_at    DATETIME(6)   NOT NULL,
    CONSTRAINT pk_core_notification PRIMARY KEY (id),
    CONSTRAINT fk_core_notification_recipient FOREIGN KEY (recipient_id) REFERENCES core_user (id),
    CONSTRAINT uq_core_notification_event_recipient UNIQUE (event_key, recipient_id)
);

CREATE INDEX ix_core_notification_recipient_read_created ON core_notification (recipient_id, read_at, created_at DESC);

-- 업무 트랜잭션이 적는 대기 표. 이 행 때문에 업무가 실패하거나 사용자 행 잠금이 늘지 않도록 외부 키와 사건 UNIQUE를 두지 않는다.
CREATE TABLE core_notification_outbox (
    id              VARCHAR(36)   NOT NULL,
    recipient_id    VARCHAR(36)   NOT NULL,
    event_key       VARCHAR(200)  NOT NULL,
    category        VARCHAR(32)   NOT NULL,
    title           VARCHAR(200)  NOT NULL,
    message         VARCHAR(1000) NOT NULL,
    target_module   VARCHAR(32)   NOT NULL,
    target_type     VARCHAR(64)   NOT NULL,
    target_id       VARCHAR(64)   NOT NULL,
    scope_id        VARCHAR(64)   NOT NULL,
    created_at      DATETIME(6)   NOT NULL,
    status          VARCHAR(16)   NOT NULL,
    attempts        INT           NOT NULL,
    next_attempt_at DATETIME(6)   NOT NULL,
    last_error      VARCHAR(64)   NULL,
    CONSTRAINT pk_core_notification_outbox PRIMARY KEY (id)
);

CREATE INDEX ix_core_notification_outbox_status_next ON core_notification_outbox (status, next_attempt_at);
