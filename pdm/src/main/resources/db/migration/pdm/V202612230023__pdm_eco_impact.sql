-- 상신할 때 계산한 ECO 영향의 근거(#15). 결재 요청마다 한 건이며 고치거나 지우지 않는다.
-- content는 docs/pdm/CONTRACT.md의 "ECO 영향 근거" 형식을 따르는 JSON이고 format_version이 그 형식의 번호다.
-- 경로가 많으면 수 MB가 되므로 TEXT(64KB)가 아니라 LONGTEXT다.
CREATE TABLE pdm_eco_impact (
    approval_id    VARCHAR(36) NOT NULL,
    eco_id         VARCHAR(36) NOT NULL,
    format_version INT         NOT NULL,
    content        LONGTEXT    NOT NULL,
    CONSTRAINT pk_pdm_eco_impact PRIMARY KEY (approval_id),
    CONSTRAINT fk_pdm_eco_impact_approval FOREIGN KEY (approval_id) REFERENCES core_approval_request (id),
    CONSTRAINT fk_pdm_eco_impact_eco FOREIGN KEY (eco_id) REFERENCES pdm_eco (id)
);
