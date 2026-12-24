-- 가장 깊은 BOM 개정 10건을 깊은 순서로 보여 준다. 제한에 얼마나 가까운지 볼 때 쓴다. 읽기 전용이며 MySQL 8.0에서 실행한다.
-- 깊이를 세는 방법은 bom-depth-over-limit.sql과 같다. depth가 900이면 순환이 있거나 900단 이상이다.
WITH RECURSIVE
limits AS (SELECT 900 AS stop_depth),
depths (bom_revision_id, depth) AS (
    SELECT bom_revision_id, 1 FROM pdm_bom_line
    UNION
    SELECT l.bom_revision_id, d.depth + 1
    FROM depths d
    JOIN pdm_bom_line l ON l.child_bom_revision_id = d.bom_revision_id
    WHERE d.depth < (SELECT stop_depth FROM limits)
),
deepest AS (SELECT bom_revision_id, MAX(depth) AS depth FROM depths GROUP BY bom_revision_id)
SELECT v.scope_id,
       v.id              AS bom_id,
       p.number          AS root_part_number,
       d.bom_revision_id,
       d.depth
FROM deepest d
JOIN pdm_bom_revision b ON b.id = d.bom_revision_id
JOIN pdm_bom_view v ON v.id = b.bom_id
JOIN pdm_part p ON p.id = v.root_part_id
ORDER BY d.depth DESC, v.scope_id, p.number, d.bom_revision_id
LIMIT 10;
