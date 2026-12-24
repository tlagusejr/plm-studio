-- 게이트가 기준으로 지정한 PDM 품목·BOM 개정. PDM 테이블은 참조하지 않고 core_revision의 (개정, 객체) 복합키로만 묶는다.
-- 결재 요청을 올릴 때 pms_gate_pdm_evidence에 그대로 복사하며, 복사본은 결재가 끝나도 남는다.
CREATE TABLE pms_gate_pdm_target (
    id            VARCHAR(36) NOT NULL,
    gate_id       VARCHAR(36) NOT NULL,
    target_module VARCHAR(32) NOT NULL,
    target_type   VARCHAR(64) NOT NULL,
    target_id     VARCHAR(64) NOT NULL,
    revision_id   VARCHAR(36) NOT NULL,
    pdm_scope_id  VARCHAR(36) NOT NULL,
    created_by    VARCHAR(36) NOT NULL,
    version       BIGINT      NOT NULL,
    created_at    DATETIME(6) NOT NULL,
    updated_at    DATETIME(6) NOT NULL,
    CONSTRAINT pk_pms_gate_pdm_target PRIMARY KEY (id),
    CONSTRAINT uq_pms_gate_pdm_target UNIQUE (gate_id, target_module, target_type, target_id),
    CONSTRAINT fk_pms_gate_pdm_target_gate FOREIGN KEY (gate_id) REFERENCES pms_gate (id),
    CONSTRAINT fk_pms_gate_pdm_target_user FOREIGN KEY (created_by) REFERENCES core_user (id),
    CONSTRAINT fk_pms_gate_pdm_target_revision FOREIGN KEY (revision_id, target_module, target_type, target_id)
        REFERENCES core_revision (id, owner_module, owner_type, owner_id),
    CONSTRAINT ck_pms_gate_pdm_target_type CHECK (target_module = 'PDM' AND target_type IN ('PART', 'BOM'))
);

CREATE TABLE pms_gate_pdm_evidence (
    id            VARCHAR(36) NOT NULL,
    request_id    VARCHAR(36) NOT NULL,
    target_module VARCHAR(32) NOT NULL,
    target_type   VARCHAR(64) NOT NULL,
    target_id     VARCHAR(64) NOT NULL,
    revision_id   VARCHAR(36) NOT NULL,
    pdm_scope_id  VARCHAR(36) NOT NULL,
    CONSTRAINT pk_pms_gate_pdm_evidence PRIMARY KEY (id),
    CONSTRAINT uq_pms_gate_pdm_evidence UNIQUE (request_id, target_module, target_type, target_id),
    CONSTRAINT fk_pms_gate_pdm_evidence_request FOREIGN KEY (request_id) REFERENCES core_approval_request (id),
    CONSTRAINT fk_pms_gate_pdm_evidence_revision FOREIGN KEY (revision_id, target_module, target_type, target_id)
        REFERENCES core_revision (id, owner_module, owner_type, owner_id),
    CONSTRAINT ck_pms_gate_pdm_evidence_type CHECK (target_module = 'PDM' AND target_type IN ('PART', 'BOM'))
);
