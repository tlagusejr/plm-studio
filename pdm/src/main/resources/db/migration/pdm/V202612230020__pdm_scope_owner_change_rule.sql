-- 범위마다 소유자를 바꿀 수 있는 사람을 정한다. 기존 범위는 지금까지의 규칙(MANAGER와 편집 역할인 현재 소유자)을 그대로 쓴다.
ALTER TABLE pdm_scope ADD COLUMN owner_change_rule VARCHAR(32) DEFAULT 'MANAGER_AND_OWNER' NOT NULL;
ALTER TABLE pdm_scope ADD CONSTRAINT ck_pdm_scope_owner_change_rule CHECK (owner_change_rule IN ('MANAGER_ONLY', 'MANAGER_AND_OWNER'));
