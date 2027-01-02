# 쓰지 않은 ECO 취소 (선택 적용)

기본 배포에는 포함하지 않는다. 정책 검토가 끝난 환경에서만 아래 순서로 켠다. H2에서는 `EcoCancelMigrationTest`와 `EcoCancelHttpTest`가 이 SQL을 적용해 확인한다. MySQL에서는 아직 실행해 보지 않았다.

## 바뀌는 것

- `ck_pdm_eco_status`에 `CANCELLED`를 더한다. 기존 행은 바꾸지 않는다.
- `pdm_eco_cancellation`에 취소한 ECO, 당시의 ECR, 사유, 취소한 사람과 시각을 남긴다.
- `pdm_ecr.eco_id`와 `uq_pdm_ecr_eco`는 그대로다. 현재 연결은 계속 ECO당 한 건이다.

## 켜는 순서

1. MySQL 8.0.19 이상인지 확인하고 DB를 백업한다.
2. 본선의 마지막 마이그레이션 번호를 확인한다. 이 파일의 번호(`V202612230030`)가 이미 쓰였거나 더 큰 번호가 적용됐으면 마지막 번호 다음으로 바꾼다. `out-of-order`는 꺼져 있다.
3. SQL 파일을 `pdm/src/main/resources/db/migration/pdm/`로 옮기는 변경을 따로 승인받아 배포한다. 기존 마이그레이션은 고치지 않는다. 파일을 옮기면 기본 스키마가 `CANCELLED`를 거부하는지 보는 `EcoCancelMigrationTest`의 첫 테스트가 실패하므로 같은 변경에서 함께 고친다.
4. 이전 버전 서버를 모두 내린 뒤 새 버전을 띄운다. 이전 버전은 `CANCELLED`를 읽지 못한다.
5. `PLM_PDM_ECO_CANCEL_SCOPES`에 승인된 범위 코드를 쉼표로 적고 재시작한다. 마이그레이션 없이 값만 넣으면 서버가 기동하지 않는다.

## 끄기와 복구

- 값을 비우고 재시작하면 새 취소만 막힌다. 이미 취소한 ECO와 이력은 계속 보인다.
- 취소한 ECO가 한 건이라도 있으면 `CANCELLED`를 모르는 이전 버전으로 되돌리지 않는다.
- MySQL은 DDL을 묶어 되돌리지 않는다. 중간에 실패하면 서버를 내린 채 `SHOW CREATE TABLE pdm_eco`와 `SHOW TABLES LIKE 'pdm_eco_cancellation'`로 끝난 문장을 확인하고, 백업에서 복원하거나 남은 문장을 적용한 뒤 Flyway 이력을 정리한다. 상태 제약이 빠진 채로 운영하지 않는다.
