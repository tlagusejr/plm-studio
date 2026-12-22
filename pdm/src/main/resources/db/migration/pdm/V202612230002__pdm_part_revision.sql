-- PDM A: 품목 개정 속성. id는 core_revision.id와 같다. 번호·상태·작성자는 core_revision만 가진다.
CREATE TABLE pdm_part_revision (
    id          VARCHAR(36)   NOT NULL,
    part_id     VARCHAR(36)   NOT NULL,
    name        VARCHAR(200)  NOT NULL,
    description VARCHAR(2000) NULL,
    unit        VARCHAR(16)   NOT NULL,
    version     BIGINT        NOT NULL,
    created_at  DATETIME(6)   NOT NULL,
    updated_at  DATETIME(6)   NOT NULL,
    CONSTRAINT pk_pdm_part_revision PRIMARY KEY (id),
    CONSTRAINT uq_pdm_part_revision_part UNIQUE (id, part_id),
    CONSTRAINT fk_pdm_part_revision_core FOREIGN KEY (id) REFERENCES core_revision (id),
    CONSTRAINT fk_pdm_part_revision_part FOREIGN KEY (part_id) REFERENCES pdm_part (id)
);
