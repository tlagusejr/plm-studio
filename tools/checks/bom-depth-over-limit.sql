-- 트리 화면의 깊이 제한을 넘는 BOM 개정을 찾는다. 읽기 전용이며 MySQL 8.0에서 실행한다.
-- 서버의 PLM_PDM_BOM_MAX_TREE_DEPTH를 바꿨다면 아래 100도 같은 값으로 바꾼다(최대 898).
-- 결과가 없으면 정상이다. 읽는 법과 할 일은 docs/predeploy-checks.md에 있다.
--
-- 맨 아래 BOM부터 위로 한 단씩 올라가며 (개정, 깊이) 쌍을 모은다. 같은 쌍은 한 번만 남겨 공유 조립품이 많아도 늘지 않는다.
-- 순환이 있으면 깊이가 끝없이 커지므로 900에서 멈춘다. MySQL의 재귀 한도(cte_max_recursion_depth, 기본 1000)보다 작아 설정을 바꾸지 않아도 끝난다.
WITH RECURSIVE
limits AS (SELECT 100 AS max_tree_depth, 900 AS stop_depth),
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
       r.sequence_no     AS revision_sequence_no,
       (SELECT MAX(x.sequence_no) FROM core_revision x WHERE x.owner_module = 'PDM' AND x.owner_type = 'BOM' AND x.owner_id = v.id)
                         AS latest_sequence_no,
       d.depth
FROM deepest d
JOIN limits ON d.depth > limits.max_tree_depth
JOIN pdm_bom_revision b ON b.id = d.bom_revision_id
JOIN pdm_bom_view v ON v.id = b.bom_id
JOIN pdm_part p ON p.id = v.root_part_id
JOIN core_revision r ON r.id = d.bom_revision_id
ORDER BY d.depth DESC, v.scope_id, p.number, r.sequence_no DESC;
