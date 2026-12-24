-- 결재 중인 ECO 가운데 변경 전 개정이 가장 최근 발행본이 아니어서 최종 승인이 막히는 대상을 찾는다.
-- 앱의 최종 승인 검사(PdmReleaseCoordinator)와 같은 규칙이다. 읽기 전용이며 MySQL 8.0에서 실행한다.
-- 결과가 없으면 정상이다. 읽는 법과 할 일은 docs/predeploy-checks.md에 있다.
SELECT e.scope_id,
       e.id               AS eco_id,
       e.number           AS eco_number,
       i.entity_type,
       i.entity_id,
       i.from_revision_id,
       latest.id          AS latest_released_revision_id
FROM pdm_eco e
JOIN pdm_eco_item i ON i.eco_id = e.id
LEFT JOIN core_revision latest
       ON latest.owner_module = 'PDM'
      AND latest.owner_type = i.entity_type
      AND latest.owner_id = i.entity_id
      AND latest.lifecycle_state = 'RELEASED'
      AND NOT EXISTS (
          SELECT 1
          FROM core_revision newer
          WHERE newer.owner_module = latest.owner_module
            AND newer.owner_type = latest.owner_type
            AND newer.owner_id = latest.owner_id
            AND newer.lifecycle_state = 'RELEASED'
            AND newer.sequence_no > latest.sequence_no
      )
WHERE e.status = 'IN_REVIEW'
  -- 둘 다 NULL이면 첫 발행이라 정상이다.
  AND NOT (i.from_revision_id <=> latest.id)
ORDER BY e.scope_id, e.number, i.sort_no;
