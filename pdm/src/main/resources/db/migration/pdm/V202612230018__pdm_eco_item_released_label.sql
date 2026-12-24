-- ECO 대상의 번호와 이름을 발행 시점 값으로 고정한다. 문서 제목은 마스터에 있어 새 초안에서 바뀌면 발행된 ECN의 표시도 바뀌었다.
ALTER TABLE pdm_eco_item ADD COLUMN released_number VARCHAR(64) NULL;
ALTER TABLE pdm_eco_item ADD COLUMN released_name VARCHAR(255) NULL;
-- 이미 발행된 문서 대상은 지금 제목으로 고정한다. 발행 당시 제목이 그사이 바뀌었다면 되돌리지 못한다.
-- 품목·BOM의 이름은 개정마다 따로 있어 채우지 않아도 바뀌지 않는다.
UPDATE pdm_eco_item
SET released_number = (SELECT d.number FROM pdm_document d WHERE d.id = pdm_eco_item.entity_id),
    released_name   = (SELECT d.title FROM pdm_document d WHERE d.id = pdm_eco_item.entity_id)
WHERE entity_type = 'DOCUMENT'
  AND eco_id IN (SELECT e.id FROM pdm_eco e WHERE e.status = 'RELEASED');
