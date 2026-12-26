# 운영 · 배포 준비 안내

이 문서는 `plm-studio`의 실행 프로파일, 환경 변수, MySQL 준비, 배포 파일 검증 및 배포 전 필수 점검 사항을 운영자 관점에서 요약합니다.

> **현재 검증 범위 안내**
> - 실제 운영 서버, 운영 인증(SSO 등), 프록시 앞단 구성, 외부 파일 저장소, 실제 운영 DB에서의 배포는 **아직 확인하지 않았습니다.**
> - 지금까지 검증된 것은 CI의 MySQL 8.0.40 빈 스키마 계약 테스트(`mysql-8.0`), 일회용 컨테이너 기반 `bootJar` 기동 확인, 합성 데이터 기반 배포 전 점검 SQL입니다.

## 1. 실행 프로파일 비교

프로파일을 지정하지 않으면 DB 데이터소스가 설정되지 않아 기동이 실패합니다.

| 프로파일 | 데이터베이스 | 데모 모드 / 시드 | 로컬 문서 Vault | 용도 |
|---|---|---|---|---|
| `local` | 파일 H2 (`./.local/plm-studio`) | `PLM_DEMO`, `PLM_SEED`로 선택 활성화 | 활성 (`./.local/vault`) | 로컬 개발·데모 체험 (`127.0.0.1` 바인딩) |
| `test` | 컨텍스트별 메모리 H2 | `PLM_DEMO`, `PLM_SEED`로 선택 활성화 | 활성 (임시 디렉터리) | 자동 통합 테스트·E2E 테스트 |
| `mysql` | 실제 MySQL 8.0 (`DB_URL` 등) | 비활성 (켜면 기동 거부) | 비활성 | 실제 MySQL 계약 테스트·로컬 MySQL 확인 |
| `prod` | `mysql` 프로파일 자동 포함 | 비활성 (켜면 기동 거부) | 비활성 (켜면 기동 거부) | 운영 배포용 기본 프로파일. 운영 인증 연동 전까지 모든 보호 API `401` |

### 기동 안전 장치 (`StartupSafetyGuard`)

애플리케이션은 빈 생성과 DB 접속 전에 위험한 설정 조합을 차단합니다.

- `prod` 프로파일에서 `jdbc:mysql:`이 아닌 DB URL, 데모 모드/시드 활성화, H2 콘솔 활성화, `local`·`test` 프로파일 동시 지정을 모두 거부합니다.
- 데모 모드/시드와 로컬 파일 문서 저장소(`plm.pdm.vault.enabled=true`)는 `local` 또는 `test` 프로파일에서만 켤 수 있습니다.
- `PLM_DEMO`와 `PLM_SEED` 환경 변수는 `local`·`test` 설정 파일에서만 읽습니다. `prod` 환경에 남아 있더라도 무시되며 데모는 꺼진 채 보호 API는 `401`을 반환합니다.

## 2. 주요 환경 변수

비밀번호·토큰·개인 경로는 코드나 설정 파일에 넣지 않고 환경 변수로 주입합니다.

| 환경 변수 | 기본값 | 적용 프로파일 | 설명 |
|---|---|---|---|
| `DB_URL` | 없음 (필수) | `mysql`, `prod` | MySQL JDBC URL (예: `jdbc:mysql://127.0.0.1:3306/plm_test`) |
| `DB_USER` | 없음 (필수) | `mysql`, `prod` | MySQL 접속 사용자 |
| `DB_PASSWORD` | 없음 (필수) | `mysql`, `prod` | MySQL 접속 비밀번호 |
| `PLM_DEMO` | `false` | `local`, `test` | 데모 헤더(`X-Demo-User`) 인증 활성화 |
| `PLM_SEED` | `false` | `local`, `test` | 기동 시 데모 계정·샘플 데이터 초기화 (`PLM_DEMO=true` 필요) |
| `PLM_LOCAL_DB` | `./.local/plm-studio` | `local` | 파일 H2 DB 경로 접두어 |
| `PLM_VAULT_ROOT` | `local`: `./.local/vault`, `test`: `${java.io.tmpdir}/plm-vault-${random.uuid}` | `local`, `test` | 로컬 문서 저장소 루트 디렉터리 |
| `PLM_PDM_BOM_MAX_TREE_DEPTH` | `100` | 전체 | BOM 트리 조회 최대 깊이 (`1`~`5000`, 변경 시 재시작 필요; 엑셀 내보내기는 항상 `100`단 고정) |

참고 설정:
- `mysql`·`prod` 프로파일은 물리 커넥션마다 `innodb_lock_wait_timeout=5`(5초)를 설정합니다.
- 파일 업로드 크기 제한은 `20MB`(요청 전체 `21MB`)입니다.
- Flyway는 `validate-on-migrate: true`, `out-of-order: false`, `clean-disabled: true`, JPA는 `ddl-auto: validate`로 동작합니다.
- ECO 상신 시 저장하는 변경 영향 근거(`pdm_eco_impact.content`, `LONGTEXT`)는 상위 BOM 경로가 많으면 수 MB까지 커질 수 있습니다. 실제 MySQL 8.0 환경에서는 서버의 `max_allowed_packet` 설정이 예상 근거 JSON 크기보다 충분한지 함께 확인하세요.

## 3. 실제 MySQL 8.0 준비 및 계약 테스트

H2의 MySQL 호환 모드 테스트는 실제 MySQL 8.0 검증을 대신하지 않습니다.

1. MySQL 8.0에 테스트 전용 빈 스키마(예: `plm_test`)와 계정을 준비합니다. **첫 테스트가 해당 스키마를 비우므로 운영·공유 DB를 절대 지정하지 마세요.**
2. 환경 변수(`DB_URL`, `DB_USER`, `DB_PASSWORD`)를 설정한 뒤 계약 테스트를 실행합니다.

**macOS / Linux (zsh · bash)**

```bash
export DB_URL="jdbc:mysql://127.0.0.1:3306/plm_test"
export DB_USER="plm"
export DB_PASSWORD="<임시-테스트-비밀번호>"
./gradlew verifyMysqlTestXml
```

**Windows (PowerShell)**

```powershell
$env:DB_URL='jdbc:mysql://127.0.0.1:3306/plm_test'
$env:DB_USER='plm'
$env:DB_PASSWORD='<임시-테스트-비밀번호>'
.\gradlew.bat verifyMysqlTestXml
```

CI의 `mysql-8.0` 작업은 PR과 `main`마다 MySQL 8.0.40 컨테이너의 빈 스키마에서 `:plm-app:testMysql`(종료 시 `verifyMysqlTestXml` 자동 실행)을 수행합니다.

### 알림 전달과 실패 복구

업무를 저장할 때 `core_notification_outbox`에 대기 행을 함께 저장하고, 서버마다 하나씩 도는 작업자가 2초마다 최대 50건을 `core_notification`으로 옮깁니다. 끄는 설정은 없습니다.

- **DB 연결**: 작업자는 업무용 풀과 따로 연결 1개를 씁니다. 서버 한 대가 쓰는 연결은 업무용 최대치보다 1개 많습니다.
- **여러 서버**: 함께 돌아도 한 번만 전달합니다. 이전 버전 서버가 처리한 업무에는 알림이 생기지 않습니다. 새 버전만 남은 뒤의 일부터 알림이 옵니다.
- **재시도**: 실패하면 10초, 1분, 5분, 30분 뒤에 다시 시도합니다. 다섯 번째도 실패하면 `FAILED`로 남기고 `알림 전달을 5회 실패해 멈췄습니다` 오류 로그를 한 번 적습니다. 로그와 `last_error`에는 오류 종류만 있고, `INTERRUPTED`는 마지막 시도 중에 서버가 멈췄다는 뜻입니다.

`FAILED` 행은 자동으로 다시 보내거나 지우지 않습니다. 원인을 고친 뒤 운영 DB 변경 승인을 받아 되돌립니다. 이미 전달된 알림이면 다시 만들지 않고 대기 행만 지웁니다.

```sql
SELECT id, category, attempts, last_error, created_at FROM core_notification_outbox WHERE status = 'FAILED' ORDER BY created_at;

UPDATE core_notification_outbox SET status = 'PENDING', attempts = 0, next_attempt_at = UTC_TIMESTAMP(6) WHERE status = 'FAILED' AND id = '<대기 행 ID>';
```

## 4. 배포 파일(`bootJar`) 빌드와 확인

실행 가능한 배포 JAR는 `plm-app` 모듈에서만 만듭니다.

```bash
./gradlew clean :plm-app:bootJar
```

- `bootJar`를 만들 때마다 `:plm-app:verifyBootJarContents`가 자동으로 실행되어, JAR 내부와 포함된 라이브러리 안에 Swagger UI, `webjars`, OpenAPI 계약 YAML 파일이 들어 있지 않은지 검증합니다.
- 일회용 환경에서 `bootJar`를 실제로 띄워 `local`의 Swagger 차단(`404`), `prod`의 빈 MySQL 마이그레이션과 보호 API `401`, 데모 활성화 시 기동 거부를 확인하는 상세 절차는 [배포 파일 기동 확인 (`docs/bootjar-smoke.md`)](../bootjar-smoke.md)을 따릅니다.

## 5. 운영 배포 전 필수 점검 요약

실제 운영 DB에 변경을 배포하기 전에는 **오너 승인 아래** 아래 세 가지 절차를 확인해야 합니다.

| 점검 항목 | 언제 필요한가 | 요약 | 상세 절차 |
|---|---|---|---|
| **배포 전 데이터 점검** | 기존 데이터가 있는 DB에 배포하기 전 | 읽기 전용 SQL로 1) 재상신이 필요한 결재 중 ECO, 2) 깊이 제한(기본 100단)을 넘는 BOM, 3) 가장 깊은 BOM 상위 10건을 점검합니다. 문제가 있으면 DB를 직접 고치지 않고 화면 절차나 `PLM_PDM_BOM_MAX_TREE_DEPTH` 조정으로 해결합니다. | [배포 전 데이터 점검 (`docs/predeploy-checks.md`)](../predeploy-checks.md) |
| **소유자 변경 규칙 배포·복구** | `V202612230020` 마이그레이션이 처음 적용되는 배포 | 이전 버전과 새 버전 서버를 함께 띄우지 말고 모두 내린 뒤 새 버전을 띄워야 합니다. MySQL DDL 두 번째 문장(CHECK 제약)만 실패했을 때의 복구 SQL 절차를 안내합니다. | [소유자 변경 규칙 배포와 복구 (`docs/pdm/owner-change-rule-deploy.md`)](../pdm/owner-change-rule-deploy.md) |
| **배포 파일 기동 스모크 테스트** | 릴리스 후보 `bootJar` 확인 시 | 일회용 Docker MySQL 8.0.40 컨테이너로 Swagger 미노출, Flyway 마이그레이션, `prod` 보호 API `401`, 데모 기동 거부를 확인합니다. | [배포 파일 기동 확인 (`docs/bootjar-smoke.md`)](../bootjar-smoke.md) |

## 브라우저 오류 확인

관리자는 **운영·모니터링 → 브라우저 오류 보기**에서 현재 인스턴스의 최근 50건을 확인합니다. 시각은 서버가 받은 UTC 시각입니다. **원래 요청** 번호가 있으면 서버의 최근 5xx 오류에서 같은 번호를 찾습니다. **접수** 번호는 보고 요청 자체의 번호입니다. 네트워크 단절처럼 원래 번호가 없으면 비어 있습니다. [접수와 조회 API 계약](../common/client-errors.yaml)에 화면·번들·오류 코드와 응답을 정리했습니다.

- 기본은 **메모리만**입니다. 최대 100건이며 재시작하면 사라집니다. 일반 로그 설정과 독립되어 있습니다.
- 파일로 보관하려면 배포 전에 각 인스턴스에 전용 영속 디렉터리를 하나씩 만들고 해당 프로세스만 쓰도록 권한을 제한하세요. 각 인스턴스의 `PLM_CLIENT_ERROR_LOG_DIR`에 서로 다른 경로를 지정하고 재시작합니다. 웹 공개 경로, 심볼릭 링크, 여러 인스턴스가 함께 쓰는 디렉터리는 피하세요. 운영 조회 권한도 제한하세요.
- **파일 보관**은 전용 경로를 설정한 상태입니다. **파일 오류**이면 권한, 공간, 마운트 상태를 확인하세요. 기록 실패는 503이며 해당 건은 목록에 넣지 않습니다. 오류 보고는 업무 요청과 별도로 처리하며 실패한 접수를 자동 반복하지 않습니다.
- 현재 파일은 `client-errors.jsonl`입니다. 한 줄에 한 건씩 기록하며 10 MiB를 넘기 전이나 UTC 날짜가 바뀐 뒤 처음 기록할 때 gzip으로 회전합니다. 보관분은 총 100 MiB까지이고 14일이 지난 파일은 기동·회전 시와 기동 중 매시간 삭제합니다. 비가동 중에도 삭제 기한을 적용해야 한다면 운영 보관 정책으로 보완하세요.
- 재기동 때 현재 파일과 가장 최근 `client-errors-*.jsonl.gz` 하나에서 각각 최대 10 MiB를 읽어 허용된 최근 기록을 복원합니다. 더 오래된 건은 권한이 있는 운영자가 해당 인스턴스의 보관 파일을 읽기 전용으로 풀어 `receiptTraceId` 또는 `report.originalTraceId`로 찾습니다. 관리자 조회는 파일이나 경로를 입력받지 않습니다.
- `plm_client_errors_total{kind}`는 수집 건수입니다. `plm_client_errors_reports_total{result}`로 제한(limited), 중복(duplicate), 형식·크기 거절(invalid, oversized), 읽기·쓰기·정리 실패(read_failed, write_failed, cleanup_failed), 복원 누락(dropped)을 구분합니다. 사용자나 요청, 경로는 태그로 쓰지 않습니다.
- 접수 POST와 관리자 조회 GET 모두 세션의 마지막 사용 시각을 갱신할 때 잠금 대기를 초과하면 409 LOCK_CONFLICT를 반환할 수 있습니다. 이는 해당 진단 요청의 실패입니다. 원래 업무 요청의 결과와 구분하세요. 보고는 자동 재시도하지 않으며 관리자는 잠시 후 다시 조회할 수 있습니다.
- 같은 사용자와 원인의 보고는 60초 내 한 건만 남습니다. 사용자별 60초에 20회, 인스턴스별 활성 사용자 키 2,048개로 제한하고 초과 시 429와 Retry-After를 돌려줍니다. 보고 내용에는 화면 코드와 번들 위치, 자산 버전, 오류 분류만 쓰며 원문과 스택은 남기지 않습니다. 배포본의 버전은 진입 파일명 `index-XXXXXXXX.js`의 8자리 해시를 base64url에서 16진수로 변환한 값입니다. MAIN은 진입 번들, BOM은 PdmBomPage 번들입니다.
- 브라우저는 로그인 확인 뒤에만 수집합니다. 한 탭에서 최근 60초 동안 최대 20회 전송을 시도합니다. 전송 실패도 횟수에 포함하며 다른 탭의 로그인 변경으로 전송 전에 버린 대기분은 제외합니다. 새로고침이나 화면 복구 후에도 한도를 유지하기 위해 탭의 sessionStorage에 전송 시각 숫자만 최대 20개 저장합니다. 다음 전송 시 만료된 시각을 제외합니다. 저장소가 차단되거나 기록이 손상되면 현재 문서의 메모리로 제한하며, 다시 열 때 이전 횟수가 누락될 수 있습니다. 서버의 사용자별 제한은 그대로 적용됩니다.
- 중복 비교 키는 메모리에 최대 40개 유지합니다. 오프라인 대기분은 메모리에 최대 5건, 60초만 유지합니다. 연결이 돌아오면 같은 로그인에서 한 번만 보내고 로그아웃이나 사용자 전환 시 버립니다. 화면 렌더링에 실패하면 저장하지 않은 입력을 확인한 뒤 **이 화면 다시 열기**를 누르세요. 자동으로 새로고침하지 않습니다.
