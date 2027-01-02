# 개발자 · AI 에이전트 내부 문서 안내

이 디렉터리(`docs/dev/`)는 저장소 곳곳에 기존 경로 그대로 남아 있는 **개발자·AI 에이전트용 작업 규칙, 아키텍처·HTTP·화면 계약, 설계서, 테스트·마이그레이션 기준선, 기술 점검 문서**를 한눈에 찾기 위한 입구입니다.

> 기존 내부 문서들의 경로는 테스트·빌드·게이트 스크립트와 기존 링크 호환성을 위해 옮기거나 삭제하지 않았습니다.
> 오너·사용자·운영자를 위한 문서는 [사람이 읽는 문서 안내 (`docs/guide/README.md`)](../guide/README.md)를 참고하세요.

## 1. 에이전트 · 협업 · 브랜치 규칙

| 문서 | 역할 |
|---|---|
| [AGENTS.md](../../AGENTS.md) | 저장소에서 작업하는 AI 에이전트·개발자가 가장 먼저 읽는 핵심 규칙(기준 문서, 모듈, 검증 명령, 쓰기 트랜잭션 규칙, 머지 조건) |
| [CLAUDE.md](../../CLAUDE.md) | Claude 세션 진입 안내 (`AGENTS.md` 참조) |
| [docs/BRANCHING.md](../BRANCHING.md) | 브랜치 전략, worktree 규칙, PR 머지 조건(`integration-gate`·`mysql-8.0`·별도 Opus 읽기 전용 검토), merge commit 강제 |

## 2. 설계 · UI 디자인 기준

| 문서 | 역할 |
|---|---|
| [docs/DESIGN-v1.2.md](../DESIGN-v1.2.md) | 1차 PMS 착수 확정 설계서(모듈·확장 SPI, DB 스키마·트랜잭션·버전 단일화, HTTP 규칙) |
| [DESIGN.md](../../DESIGN.md) | IBM Carbon Design System 기반 UI 색상·타이포그래피·레이아웃 토큰 및 린트 기준 |
| [docs/gate-pdm-baseline.md](../gate-pdm-baseline.md) | 게이트 PDM 기준선 기능(#19~#22)의 결정 사항, 논리 저장 계약, 권한·마스킹, 잠금·검증 사슬, 오류 계약 |
| [docs/pdm/mbom.md](../pdm/mbom.md) | MBOM 업무 규칙(#23~#27), 용도별(EBOM/MBOM) 동작 표, 순환·역조회 규칙, 데이터 계약 |

## 3. 구현 · API · 화면 계약

| 문서 | 역할 |
|---|---|
| [docs/openapi.yaml](../openapi.yaml) | PMS·공통 결재함·관리자 HTTP API OpenAPI 3.0.3 계약 |
| [docs/common/notifications.yaml](../common/notifications.yaml) | 인앱 알림 HTTP API OpenAPI 3.0.3 계약 (`NotificationContractTest`가 코드와 비교, Swagger UI에는 없음) |
| [docs/common/openapi.yaml](../common/openapi.yaml) | 개발자용 공통 API 계약. 실로그인·비밀번호 초기화, 모니터링·캐시, 공통 코드·시스템 설정의 23개 작업을 다룬다. [브라우저 오류](../common/client-errors.yaml)는 별도 계약이다. 저장소에서 직접 열며 Swagger UI에는 포함되지 않는다. |
| [docs/common/client-errors.yaml](../common/client-errors.yaml) | 브라우저 오류 접수와 관리자 조회 2개 작업의 OpenAPI 3.1 계약 (`CommonOpenApiContractTest`·`ClientErrorContractTest`가 코드와 비교, Swagger UI 미포함). 사용자 알림과 구분하며 인증·캐시·설정은 [공통 API](../common/openapi.yaml)를 따른다. |
| [docs/common/admin-audit-search.yaml](../common/admin-audit-search.yaml) | 권한 매트릭스와 업무 감사 검색·CSV 내보내기 3개 작업의 OpenAPI 3.1 계약 (`AdminAuditSearchContractTest`가 코드와 비교, Swagger UI 미포함) |
| [docs/common/numbering.yaml](../common/numbering.yaml) | 채번 규칙 관리와 번호 발급 4개 작업의 OpenAPI 3.1 계약 (`NumberingContractTest`가 코드와 비교, Swagger UI 미포함) |
| [docs/common/pdm-import.yaml](../common/pdm-import.yaml) | 품목·EBOM 엑셀 일괄 등록(양식·미리보기·반영) 3개 작업의 OpenAPI 3.0.3 계약 (`BulkImportContractTest`가 코드와 비교, Swagger UI 미포함) |
| [docs/pdm/CONTRACT.md](../pdm/CONTRACT.md) | PDM 2차 공통 계약(파일 경계, HTTP 규칙, 오류 코드, 권한·소유자 변경 규칙, 선택 정책, CAD 비교, 데이터·잠금·게이트 검증 기준) |
| [docs/pdm/openapi.yaml](../pdm/openapi.yaml) | PDM HTTP API OpenAPI 3.0.3 계약 (63개 작업, `PdmOpenApiContractTest`가 코드와 비교) |
| [docs/pdm/cad-comparison/README.md](../pdm/cad-comparison/README.md) | CAD 부품 목록(CSV·TSV·TXT)과 저장된 EBOM 비교 사용법·규칙·오류 코드 및 [예상 결과](../pdm/cad-comparison/expected-comparison.md) |
| [docs/pdm/large-lists-and-conflicts.md](../pdm/large-lists-and-conflicts.md) | 품목·문서·BOM·ECO·대시보드 쪽 조회 규칙과 `plm_conflict_stale_total` 버전 충돌 지표 |
| [docs/pdm/mbom-draft-source-correction.md](../pdm/mbom-draft-source-correction.md) | 작성 중 MBOM 원본 정정 선택 기능(기본 꺼짐, 오너 결정 대기) 계약 |
| [docs/pdm/ui-contract.md](../pdm/ui-contract.md) | 프론트엔드 공통 훅(`useScopedQuery`·`useScopedMutation`·`useVersionedDraft`)과 `BomView` 컴포넌트 계약 |
| [frontend/src/features/pdm/bom-view/README.md](../../frontend/src/features/pdm/bom-view/README.md) | `BomView` 순수 표현 컴포넌트 공개 진입점, 컨테이너 연결 예시, 접근성·반응형 계약 요약 |
| [docs/dev/wave2-contract.md](wave2-contract.md) | 이전 `README.md`에서 분리한 1차 Wave 2 구현 계약 전문 (역사적 참고 문서) |

## 4. 스키마 계약 SQL · 테스트 기준선 파일

> 기준선 JSON 파일과 스키마 계약 SQL은 승인 없이 수정하지 않습니다.

| 파일 | 검증 대상 및 도구 |
|---|---|
| [docs/test-baseline.json](../test-baseline.json) | Gradle JUnit XML 기준선 (`./gradlew check`, `verifyTestBaseline`, `verifyMysqlTestXml`) |
| [docs/pdm/results-baseline.json](../pdm/results-baseline.json) | 통합 게이트 테스트 건수 하한 (`tools/gates/verify_results.py`) |
| [docs/pdm/frozen-tests.json](../pdm/frozen-tests.json) | 삭제·약화 금지 고정 테스트 목록 (`tools/gates/verify_results.py`) |
| [docs/pdm/required-cases.json](../pdm/required-cases.json) | 필수 시나리오 사례 목록 (`tools/gates/verify_results.py`) |
| [docs/pdm/migration-baselines.json](../pdm/migration-baselines.json) | 동결된 Flyway SQL 기준 커밋 목록 (`tools/gates/migration_gate.py`) |
| [docs/pdm/bom-schema-contract.sql](../pdm/bom-schema-contract.sql) | EBOM 기준 DDL 계약 (`PdmBomSchemaContractTest`, Flyway 미실행) |
| [docs/pdm/bom-mbom-extension.sql](../pdm/bom-mbom-extension.sql) | MBOM 확장 DDL 계약 예시 (`PdmBomSchemaContractTest`, Flyway 미실행) |

## 5. CI 워크플로 · 게이트 스크립트 및 테스트

| 파일 | 역할 |
|---|---|
| [.github/workflows/ci.yml](../../.github/workflows/ci.yml) | PR·`main` CI 워크플로(`build-test`, `e2e`, `integration-gate`, `mysql-8.0`) |
| [tools/gates/integration.py](../../tools/gates/integration.py) | 통합 검증 실행기(전체 실행 및 CI용 `--part server\|e2e` 분할 실행) |
| [tools/gates/migration_gate.py](../../tools/gates/migration_gate.py) | Flyway SQL 불변·단조 증가 버전 게이트 (`docs/pdm/migration-baselines.json` 및 `--base` 기준) |
| [tools/gates/verify_results.py](../../tools/gates/verify_results.py) | JUnit·Vitest·Playwright 결과 기준선, 고정 테스트, 필수 사례 검증기 |
| [tools/gates/tests/test_ci_workflow.py](../../tools/gates/tests/test_ci_workflow.py) | `integration-gate` 집계 조건과 검증 명령·`--base` 누락/우회 방지 테스트 |
| [tools/gates/tests/test_integration.py](../../tools/gates/tests/test_integration.py) | 통합 게이트 단계 구성, `--part` 분할, CLI 옵션·출력 검증 테스트 |
| [tools/gates/tests/test_migration_gate.py](../../tools/gates/tests/test_migration_gate.py) | Flyway SQL 불변 게이트 정상·위반 fixture 테스트 |
| [tools/gates/tests/test_verify_results.py](../../tools/gates/tests/test_verify_results.py) | 결과 기준선·고정 테스트·필수 사례 판정 테스트 |

## 6. 배포 · 데이터 점검 기술 문서

| 문서 | 역할 |
|---|---|
| [docs/bootjar-smoke.md](../bootjar-smoke.md) | 일회용 Docker MySQL 8.0.40 환경에서 `bootJar` 노출 경로·`prod` 보호 API·기동 거부 확인 절차 |
| [docs/predeploy-checks.md](../predeploy-checks.md) | 읽기 전용 SQL(`tools/checks/*.sql`)을 사용한 배포 전 ECO·BOM 깊이 점검 방법과 대응 절차 |
| [docs/pdm/owner-change-rule-deploy.md](../pdm/owner-change-rule-deploy.md) | `V202612230020` 배포 시 무중단 동시 기동 금지 이유와 DDL 부분 실패 복구 절차 |
| [docs/pdm/optional/eco-cancel/README.md](../pdm/optional/eco-cancel/README.md) | 쓰지 않은 ECO 초안 취소 선택 적용 절차 및 선택 SQL(`V202612230030__pdm_eco_cancel.sql`, 기본 배포 미포함) |
| [ops/monitoring/README.md](../../ops/monitoring/README.md) | 독립 Prometheus + Grafana 모니터링 스택 구성 및 메트릭 확인 절차 |
| [ops/jenkins/README.md](../../ops/jenkins/README.md) | 수동 릴리스 빌드(`Jenkinsfile`, `release.py`) 및 격리 호스트 계획 전환(`switch.py`, `deploy.sh`, `rollback.sh`) 안내 |

## 7. 개발자 주요 검증 명령

저장소 루트에서 실행합니다(Windows PowerShell은 `./gradlew` 대신 `.\gradlew.bat` 사용).

```bash
# 1) W1 단독 커밋 검증
./gradlew :plm-core:test :pms:compileKotlin :pms:compileTestFixturesKotlin :plm-app:test \
  --tests "studio.plm.ArchitectureRulesTest" --tests "studio.plm.it.core.*" --warning-mode all
./gradlew verifyTestBaseline -PtestBaselineStage=wave1

# 2) 통합 검증: 전체 테스트·기준선·bootJar 내용 검증
# -PtestBaselineStage 생략 시 docs/test-baseline.json의 integration 단계가 기본 기준선이다.
./gradlew clean check :plm-app:bootJar --warning-mode all

# 3) Python 게이트·CI 워크플로 단위 테스트
python -m unittest discover -s tools/gates/tests -v

# 4) 통합 게이트 스크립트 (Python 3.12+ 필요, 산출물은 .local/ 아래에 생성)
python tools/gates/integration.py --stage wave1
python tools/gates/integration.py --stage integration --base <동결 SHA>
# CI 분할 실행 (로컬에서는 보통 옵션 없이 전체 실행; --part e2e는 --base와 함께 쓸 수 없음)
python tools/gates/integration.py --stage integration --part server --base <동결 SHA>
python tools/gates/integration.py --stage integration --part e2e

# 5) 실제 MySQL 8.0 계약 테스트 (전용 스키마 plm_test, DB_URL·DB_USER·DB_PASSWORD 필요)
# 주의: 테스트가 지정한 plm_test 스키마를 비우므로 운영·공유 DB에는 절대 실행하지 마세요.
./gradlew verifyMysqlTestXml
```

### 참고 운영·개발 절차

- **`check` 기본 기준선**: `./gradlew check`는 `-PtestBaselineStage`를 생략하면 `docs/test-baseline.json`의 `integration` 단계를 기본 기준으로 4개 모듈의 H2 JUnit XML(`verifyTestBaseline`)을 검증합니다. H2 테스트의 `--tests` 부분 실행은 기준선 게이트를 거치지 않으며, 실제 MySQL 테스트(`:plm-app:testMysql` / `verifyMysqlTestXml`)는 `check`에 포함되지 않습니다.
- **`--part server|e2e` 분할 실행**: CI는 `build-test`에서 `--part server`(마이그레이션 게이트·게이트 fixture·`clean check :plm-app:bootJar`·Vitest·프런트 빌드)를, `e2e`에서 `--part e2e`(`bootJar`·`dist` 빌드·Playwright E2E)를 병렬 실행하고 마지막 요약 줄에 `part=server` 또는 `part=e2e`를 표시합니다. `--part e2e`는 마이그레이션 게이트를 돌리지 않으므로 `--base`와 함께 주면 오류로 거절됩니다.
- **깨진 GitHub Actions 캐시 삭제·무효화**: CI의 Gradle 의존성 캐시(`gradle-deps-<runner.os>-...`)는 `build-test`만 저장하고 `e2e`·`mysql-8.0`은 읽기만 합니다. 캐시 손상으로 빌드가 실패하면 GitHub 저장소의 **Actions → Caches** 또는 `gh cache list` / `gh cache delete <cache-id>`로 해당 `gradle-deps-*` 캐시 항목을 삭제한 뒤 작업을 재실행합니다(`restore-keys`가 이전 캐시를 복원할 수 있으므로 손상된 항목을 함께 삭제합니다). 캐시 구성 변경으로 전체 무효화가 필요하면 `.github/workflows/ci.yml`의 캐시 키 접두사를 변경합니다.
- **Swagger UI 명세 수정 시 재기동 필요**: `docs/openapi.yaml`과 `docs/pdm/openapi.yaml`은 Gradle `swaggerUiResources` 태스크가 `plm-app/build/swagger-ui-resources`로 복사해 개발 클래스패스에 넣습니다. 명세를 수정한 뒤 Swagger UI(`http://127.0.0.1:8080/swagger-ui`)에 반영하려면 `:plm-app:bootRun`을 재기동해야 합니다(응답에 `Cache-Control: no-cache`가 설정되어 있어 재기동 후 브라우저 새로고침으로 최신 명세가 보입니다).

프론트엔드(`frontend/`) 검증:

```bash
cd frontend
npm ci
npm run test:run
npm run build
npm run e2e
```
