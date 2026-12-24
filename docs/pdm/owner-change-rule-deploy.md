# 소유자 변경 규칙 배포와 복구

`V202612230020__pdm_scope_owner_change_rule.sql`이 처음 들어가는 배포에서만 필요하다. 기능의 규칙은 [CONTRACT.md](CONTRACT.md) 3절에 있다.

## 배포할 때

**이전 버전 서버를 모두 내린 뒤 새 버전을 띄운다.** 두 버전을 함께 띄우지 않는다.

- 이전 버전의 코드에는 규칙을 읽는 곳이 없다. 범위를 "관리자만"으로 바꿔도 이전 버전 서버로 간 요청은 편집자 소유자의 소유자 변경을 그대로 받아들인다.
- 새 버전으로 바꾼 뒤 이전 버전으로 되돌려도 같다. 이때는 이미 저장한 "관리자만" 규칙이 적용되지 않는다.

## 두 번째 문장만 실패했을 때

SQL은 `owner_change_rule` 열을 더하고, 이어서 값의 범위를 막는 CHECK 제약을 더한다. MySQL은 DDL을 한 문장씩 커밋하므로 두 번째가 실패해도 열은 남는다. 서버는 기동하지 못하고, 원인을 없앤 뒤 다시 띄워도 `Migrations have failed validation` 오류로 계속 멈춘다. SQL 파일은 고치지 않는다.

1. 서버를 모두 내리고 DB를 백업한다.
2. 상태를 확인한다.

   ```sql
   -- success가 0인 202612230020 한 행
   SELECT version, success FROM flyway_schema_history ORDER BY installed_rank DESC LIMIT 1;
   -- 한 행이면 첫 문장은 적용됐다
   SHOW COLUMNS FROM pdm_scope LIKE 'owner_change_rule';
   -- 0행이면 두 번째 문장은 적용되지 않았다
   SELECT constraint_name FROM information_schema.table_constraints
   WHERE table_schema = DATABASE() AND table_name = 'pdm_scope' AND constraint_name = 'ck_pdm_scope_owner_change_rule';
   ```

   `success`가 0이고 열만 있으면 다음으로 간다. 열도 없으면 첫 문장이 실패한 것이므로 4번에서 `DELETE`만 실행한다. 제약까지 있으면 이 문서의 경우가 아니므로 멈추고 원인을 따로 조사한다.

3. 서버 로그의 `Error Code`와 `Message`로 원인을 찾아 없앤다.
4. 절반만 적용된 열과 실패 기록을 지운다. 새 버전 서버가 뜬 적이 없으므로 열에는 기본값만 있다.

   ```sql
   ALTER TABLE pdm_scope DROP COLUMN owner_change_rule;
   DELETE FROM flyway_schema_history WHERE version = '202612230020' AND success = 0;
   ```

5. 서버를 띄운다. SQL이 처음부터 다시 적용된다. 2번의 조회에서 `success`가 1이고 열과 제약이 모두 있으면 끝났다.

## 확인한 것

2026-12-24, MySQL 8.0.40과 합성 데이터로 실행했다. 같은 이름의 제약을 미리 만들어 두 번째 문장만 실패시켰고(3822), 다시 기동해도 멈추는 것과 위 순서로 복구되는 것을 확인했다. 기존 범위의 `version`은 바뀌지 않았고 규칙은 `MANAGER_AND_OWNER`다. 두 버전을 함께 띄워 보지는 않았고, 이전 버전이 규칙을 모른다는 것은 코드로 확인했다.
