-- 소유자가 아닌 PM이 소유자를 바꾸면 프로젝트 취소 권한은 원래 가진 사람에게 남는다. 소유자와 같으면 NULL이다.
ALTER TABLE pms_project ADD COLUMN cancel_owner_id VARCHAR(36) NULL;
ALTER TABLE pms_project ADD CONSTRAINT fk_pms_project_cancel_owner FOREIGN KEY (cancel_owner_id) REFERENCES core_user (id);
