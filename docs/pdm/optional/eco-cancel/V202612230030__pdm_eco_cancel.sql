-- 선택 적용: 쓰지 않은 ECO 초안의 취소. 기본 배포에는 포함하지 않으며 README.md의 절차로만 적용한다.
-- pdm_ecr.eco_id와 uq_pdm_ecr_eco는 그대로 둔다. 현재 연결은 여전히 ECO당 한 건이고 이전 연결은 아래 표에 남는다.
-- MySQL 8.0.19 이상이 필요하다(DROP CONSTRAINT). H2에서는 EcoCancelMigrationTest와 EcoCancelHttpTest가 적용해 확인하며, MySQL에서는 아직 실행해 보지 않았다.
ALTER TABLE pdm_eco DROP CONSTRAINT ck_pdm_eco_status;
ALTER TABLE pdm_eco ADD CONSTRAINT ck_pdm_eco_status CHECK (status IN ('DRAFT', 'IN_REVIEW', 'RELEASED', 'CANCELLED'));

CREATE TABLE pdm_eco_cancellation (
    eco_id       VARCHAR(36)  NOT NULL,
    ecr_id       VARCHAR(36)  NULL,
    reason       VARCHAR(500) NOT NULL,
    cancelled_by VARCHAR(36)  NOT NULL,
    cancelled_at DATETIME(6)  NOT NULL,
    CONSTRAINT pk_pdm_eco_cancellation PRIMARY KEY (eco_id),
    CONSTRAINT fk_pdm_eco_cancellation_eco FOREIGN KEY (eco_id) REFERENCES pdm_eco (id),
    CONSTRAINT fk_pdm_eco_cancellation_ecr FOREIGN KEY (ecr_id) REFERENCES pdm_ecr (id),
    CONSTRAINT fk_pdm_eco_cancellation_user FOREIGN KEY (cancelled_by) REFERENCES core_user (id)
);
CREATE INDEX ix_pdm_eco_cancellation_ecr ON pdm_eco_cancellation (ecr_id, cancelled_at);
