CREATE TABLE core_system_setting (
    setting_key   VARCHAR(64)   NOT NULL,
    setting_value VARCHAR(1000) NOT NULL,
    value_type    VARCHAR(24)   NOT NULL,
    is_public     BOOLEAN       NOT NULL,
    description   VARCHAR(300)  NOT NULL,
    version       BIGINT        NOT NULL,
    created_at    DATETIME(6)   NOT NULL,
    updated_at    DATETIME(6)   NOT NULL,
    CONSTRAINT pk_core_system_setting PRIMARY KEY (setting_key)
);

-- 시드를 다시 실행해도 관리자가 바꾼 값과 버전을 유지한다.
INSERT INTO core_system_setting
    (setting_key, setting_value, value_type, is_public, description, version, created_at, updated_at)
VALUES
    ('UI_NOTICE_BANNER', '', 'STRING', TRUE, '전역 공지 배너', 0, CURRENT_TIMESTAMP(6), CURRENT_TIMESTAMP(6)),
    ('UI_DEFAULT_PAGE_SIZE', '20', 'INTEGER', TRUE, '기본 페이지 크기', 0, CURRENT_TIMESTAMP(6), CURRENT_TIMESTAMP(6)),
    ('UPLOAD_POLICY_NOTICE', '', 'STRING', TRUE, '파일 업로드 정책 안내', 0, CURRENT_TIMESTAMP(6), CURRENT_TIMESTAMP(6)),
    ('SESSION_IDLE_NOTICE', '', 'STRING', TRUE, '세션 만료 안내', 0, CURRENT_TIMESTAMP(6), CURRENT_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE setting_key = setting_key;
