-- 실제 로그인 인증용 자격 증명과 불투명 세션 테이블.
-- 기존 core_user 테이블은 변경하지 않고 별도 테이블로 분리해 계약·조회 영역과 비밀번호 해시를 격리한다.

CREATE TABLE core_user_credential (
    user_id              VARCHAR(36)  NOT NULL,
    password_hash        VARCHAR(100) NOT NULL,
    must_change_password BOOLEAN      NOT NULL DEFAULT FALSE,
    failed_attempts      INT          NOT NULL DEFAULT 0,
    locked_until         DATETIME(6)  NULL,
    password_updated_at  DATETIME(6)  NOT NULL,
    version              BIGINT       NOT NULL,
    created_at           DATETIME(6)  NOT NULL,
    updated_at           DATETIME(6)  NOT NULL,
    CONSTRAINT pk_core_user_credential PRIMARY KEY (user_id),
    CONSTRAINT fk_core_user_credential_user FOREIGN KEY (user_id) REFERENCES core_user (id),
    CONSTRAINT ck_core_user_credential_failed CHECK (failed_attempts >= 0)
);

CREATE TABLE core_auth_session (
    id           VARCHAR(36) NOT NULL,
    user_id      VARCHAR(36) NOT NULL,
    token_hash   VARCHAR(64) NOT NULL,
    csrf_token   VARCHAR(64) NOT NULL,
    expires_at   DATETIME(6) NOT NULL,
    revoked_at   DATETIME(6) NULL,
    last_seen_at DATETIME(6) NOT NULL,
    created_at   DATETIME(6) NOT NULL,
    CONSTRAINT pk_core_auth_session PRIMARY KEY (id),
    CONSTRAINT fk_core_auth_session_user FOREIGN KEY (user_id) REFERENCES core_user (id),
    CONSTRAINT uq_core_auth_session_token_hash UNIQUE (token_hash)
);

CREATE INDEX ix_core_auth_session_user_revoked ON core_auth_session (user_id, revoked_at);
CREATE INDEX ix_core_auth_session_expires ON core_auth_session (expires_at);
