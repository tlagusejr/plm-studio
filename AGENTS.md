# AGENTS.md

plm-studio는 NPD 프로젝트의 WBS·게이트·산출물·결재·이슈(PMS)와 품목·BOM·문서·설계 변경(PDM)을 다루는 PLM이다. 이 파일은 에이전트가 저장소에서 작업할 때 먼저 읽는 안내서다.

## 기준 문서

- 설계: `docs/DESIGN-v1.2.md`
- PMS HTTP 계약: `docs/openapi.yaml`
- 공통·확장 HTTP 계약: `docs/common/openapi.yaml`, `docs/common/client-errors.yaml`, `docs/common/notifications.yaml`, `docs/common/admin-audit-search.yaml`, `docs/common/numbering.yaml`, `docs/common/pdm-import.yaml`
- PDM 계약: `docs/pdm/CONTRACT.md`, `docs/pdm/openapi.yaml`, `docs/pdm/ui-contract.md`
- 테스트 기준선: `docs/test-baseline.json`, `docs/pdm/*-baseline.json`, `docs/pdm/required-cases.json`

설계·계약 문서와 코드가 다르면 임의로 한쪽만 바꾸지 말고, 어느 쪽이 기준인지 먼저 확인한다.

## 모듈

| 모듈 | 책임 |
|---|---|
| `plm-core` | 사용자·세션 인증, 순차 결재 엔진, 리비전·파일 메타, Baseline, 모듈 링크, 감사·검색, 캐시, 공통 코드, 시스템 설정, 채번, 알림, SPI |
| `pms` | 공용 포트(`studio.plm.pms.api`), 프로젝트·게이트·WBS·산출물·티켓 |
| `pdm` | 공용 포트(`studio.plm.pdm.api`), 품목·BOM/MBOM·CAD 비교·엑셀 일괄 등록·문서·설계 변경(ECR/ECO/ECN)·선택 정책 |
| `plm-app` | 실행 진입점, 공통 결재함·인증·관리자·모니터링·캐시·공통 코드·시스템 설정·채번·알림·브라우저 오류 API, 프로파일, 통합 테스트. `bootJar`는 여기만 만든다 |
| `frontend` | React 화면 (Vite, Vitest, Playwright) |

## 실행과 검증

Java 21이 필요하다. Gradle은 래퍼를 쓴다: macOS/Linux는 `./gradlew`, Windows PowerShell은 `.\gradlew.bat`.

```bash
# 로컬 실행 (파일 H2, 데모 시드)
PLM_DEMO=true PLM_SEED=true ./gradlew :plm-app:bootRun --args='--spring.profiles.active=local'

# 전체 테스트와 기준선
./gradlew clean check :plm-app:bootJar --warning-mode all

# 게이트 스크립트
python tools/gates/integration.py --stage wave1
python tools/gates/integration.py --stage integration --base <동결 SHA>

# 실제 MySQL 8.0 (전용 스키마 plm_test, DB_URL·DB_USER·DB_PASSWORD)
./gradlew verifyMysqlTestXml
```

프런트엔드는 `frontend/`에서 `npm ci`, `npm run test:run`, `npm run build`, `npm run e2e`를 쓴다.

- 프로파일: `local`(파일 H2), `test`(메모리 H2), `mysql`, `prod`(세션 로그인·쓰기 CSRF 검사, 미인증 보호 API 401)
- 데모 모드에서는 `X-Demo-User` 헤더로 사용자를 고른다(admin, pm, engineer, qa, director, viewer, outsider).
- H2 결과는 MySQL 검증을 대신하지 않는다. MySQL 테스트를 돌리지 않았으면 결과를 통과로 적지 않는다.
- 게이트·테스트 산출물은 `.local/` 아래에 남기고 커밋하지 않는다.

## 작업 규칙

- 버그 수정은 재현 테스트를 먼저 넣고 고친다.
- 기준선 파일(`*-baseline.json`, `frozen-tests.json`, `required-cases.json`)과 스키마 계약 SQL은 승인 없이 수정하지 않는다.
- 쓰기 트랜잭션은 `ProjectAccess.lockForWrite`를 먼저 호출하고 `finishWrite`로 끝낸다. 승인 엔진·리비전·감사·게이트 통과 사슬은 호출자 트랜잭션을 요구한다.
- 비밀번호·토큰·개인 경로를 코드·문서·커밋에 남기지 않는다. DB 비밀번호는 환경 변수로 받는다.
- 기존 동작을 바꾸지 않는 리팩토링과 동작 변경은 커밋을 나눈다.

## 브랜치와 머지

- `main`이 안정·기본 브랜치다. 작업 브랜치 `feature/`·`fix/`·`refactor/<scope>`는 최신 `main`에서 만들고, 워커마다 worktree를 따로 쓴다.
- 머지 조건: PR, CI `integration-gate`·`mysql-8.0` 성공, 구현에 참여하지 않은 별도 Opus 세션의 읽기 전용 검토에서 Critical/High/Medium 미해결 0건(오너가 처리를 결정한 지적은 PR에 남은 위험으로 적는다).
- merge commit으로만 병합한다. `main` 직접 push, 강제 push, 검사 우회, 테스트 약화, 오너 승인 없는 배포·브랜치 삭제는 금지다.
- 전체 규칙은 [docs/BRANCHING.md](docs/BRANCHING.md)를 따른다.
