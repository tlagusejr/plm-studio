-- 후속 MBOM 확장 예시. 이번 범위에서는 구현하지 않으며 마이그레이션으로 추가하지 않는다.
-- 기존 테이블과 발행본을 바꾸지 않고 새 테이블만 더해 확장할 수 있음을 계약 테스트로 증명한다.

-- MBOM 개정 하나는 원본 EBOM 개정 하나를 고정한다.
CREATE TABLE pdm_mbom_source (
    mbom_revision_id VARCHAR(36) NOT NULL,
    ebom_revision_id VARCHAR(36) NOT NULL,
    CONSTRAINT pk_pdm_mbom_source PRIMARY KEY (mbom_revision_id),
    CONSTRAINT uq_pdm_mbom_source UNIQUE (mbom_revision_id, ebom_revision_id),
    CONSTRAINT fk_pdm_mbom_source_mbom FOREIGN KEY (mbom_revision_id) REFERENCES pdm_bom_revision (id),
    CONSTRAINT fk_pdm_mbom_source_ebom FOREIGN KEY (ebom_revision_id) REFERENCES pdm_bom_revision (id)
);

-- 행 대응은 양쪽의 계보 키로 한다. 분할·병합을 위해 다대다다.
CREATE TABLE pdm_mbom_line_map (
    mbom_revision_id VARCHAR(36) NOT NULL,
    mbom_line_key    VARCHAR(36) NOT NULL,
    ebom_revision_id VARCHAR(36) NOT NULL,
    ebom_line_key    VARCHAR(36) NOT NULL,
    CONSTRAINT pk_pdm_mbom_line_map PRIMARY KEY (mbom_revision_id, mbom_line_key, ebom_line_key),
    CONSTRAINT fk_pdm_mbom_line_map_source FOREIGN KEY (mbom_revision_id, ebom_revision_id)
        REFERENCES pdm_mbom_source (mbom_revision_id, ebom_revision_id),
    CONSTRAINT fk_pdm_mbom_line_map_mbom FOREIGN KEY (mbom_revision_id, mbom_line_key) REFERENCES pdm_bom_line (bom_revision_id, line_key),
    CONSTRAINT fk_pdm_mbom_line_map_ebom FOREIGN KEY (ebom_revision_id, ebom_line_key) REFERENCES pdm_bom_line (bom_revision_id, line_key)
);
