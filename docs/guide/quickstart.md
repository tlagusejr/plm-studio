# 빠른 시작 · 체험 가이드

이 문서는 로컬 PC에서 `plm-studio`를 데모 데이터와 함께 실행하고, 여러 역할을 바꿔 가며 주요 업무 흐름을 체험하는 방법을 안내합니다.

## 1. 사전 요구사항

| 도구 | 필요 버전 | 용도 |
|---|---|---|
| **Java (JDK)** | 21 | 백엔드(Spring Boot + Gradle) 실행·테스트 |
| **Node.js / npm** | Node 24 권장 (CI 기준) | 프론트엔드(Vite + React) 실행·테스트 |
| **Python** *(선택)* | 3.12 이상 | 개발자용 통합 게이트 스크립트(`tools/gates/integration.py`) 실행 시 |
| **MySQL / Docker** *(선택)* | MySQL 8.0 | 실제 MySQL 계약 테스트(`verifyMysqlTestXml`)나 `mysql`/`prod` 프로파일 확인 시 |

버전 확인:

```bash
java -version
node -v
```

## 2. 로컬 데모 실행

백엔드(`8080`)와 프론트엔드(`5173`)를 각각 별도 터미널에서 실행합니다.

### 백엔드 실행 (저장소 루트)

`PLM_DEMO=true`는 데모 사용자 전환을, `PLM_SEED=true`는 초기 샘플 데이터 생성을 켭니다. `--spring.profiles.active=local`을 지정하면 파일 기반 H2 DB(`.local/plm-studio.mv.db`)와 로컬 문서 저장소(`.local/vault`)를 사용합니다.

**macOS / Linux (zsh · bash)**

```bash
PLM_DEMO=true PLM_SEED=true ./gradlew :plm-app:bootRun --args='--spring.profiles.active=local'
```

**Windows (PowerShell)**

```powershell
$env:PLM_DEMO='true'; $env:PLM_SEED='true'
.\gradlew.bat :plm-app:bootRun --args='--spring.profiles.active=local'
```

로그에 `Started PlmStudioApplication`과 `데모 데이터 확인을 마쳤습니다.`가 보이면 준비된 것입니다.

### 프론트엔드 실행 (`frontend/` 폴더)

새 터미널에서 아래 명령을 실행합니다.

```bash
cd frontend
npm ci
npm run dev
```

브라우저에서 **`http://127.0.0.1:5173`** 을 엽니다.

- 개발 서버(`127.0.0.1:5173`)는 `/api` 요청을 자동으로 `http://127.0.0.1:8080`으로 전달합니다.
- 처음 접속하면 기본 데모 계정인 `pm`으로 열리며, 화면 오른쪽 위 **데모 사용자 전환** 선택 상자에서 언제든 다른 계정으로 바꿀 수 있습니다.

![로컬 데모 첫 화면 — 박프로 PM 대시보드](../images/dashboard.png)
*그림은 예시 자료를 더한 상태입니다. 처음 실행한 화면과는 진척률, 티켓, 결재 건수가 다릅니다.*

## 3. 데모 계정과 역할 차이

`PLM_SEED=true`로 실행하면 아래 7개 계정이 준비됩니다. 이미 존재하는 계정은 재실행 시 덮어쓰지 않습니다.

| login | 표시 이름 | 시스템 역할 | `NPD-001` / `NPD-002` 역할 | `PDM-001` 역할 | 체험에 쓰기 좋은 작업 |
|---|---|---|---|---|---|
| `pm` | 박프로 PM | `USER` | `PM` (소유자) | `MANAGER` (소유자) | 프로젝트·WBS·게이트 관리, PDM 멤버·소유자 변경 규칙 설정 |
| `engineer` | 김설계 엔지니어 | `USER` | `MEMBER` (담당자) | `EDITOR` (편집자) | 산출물 개정·이슈 처리, 품목·EBOM/MBOM·문서·ECR·ECO 작성과 상신 |
| `qa` | 이품질 QA | `USER` | `APPROVER` (결재자) | `APPROVER` (결재자) | 결재함에서 대기 중인 `NPD-002` 산출물 및 상신된 게이트/ECO 결재 |
| `director` | 최이사 개발총괄 | `USER` | `APPROVER` (결재자) | `APPROVER` (결재자) | 2차 순차 결재자 역할 체험 |
| `admin` | 시스템 관리자 | `ADMIN` | 비멤버(전체 조회만) | 비멤버(전체 조회만) | 관리자 메뉴(`/admin/users`, `/admin/audit`, `/admin/monitoring`, `/admin/cache`, `/admin/codes`, `/admin/settings`, `/admin/permissions`, `/admin/numbering`) 관리 |
| `viewer` | 정조회 열람자 | `USER` | `VIEWER` | `VIEWER` | 읽기 전용 화면 및 편집 버튼 비활성화 확인 |
| `outsider` | 한외부 비멤버 | `USER` | 미소속 | 미소속 | 접근 가능한 프로젝트·PDM 범위가 없을 때의 권한 차단 확인 |

### 함께 만들어지는 데모 데이터

- **PMS 프로젝트 2건**:
  - `NPD-001` (`전동 구동 모듈`): `PLAN` 게이트 진행 중. WBS 작업 2건(`요구사항 분석` 100% → FS → `시제품 제작` 0%), 필수 산출물 `요구사항서`(DRAFT v1), 미해결 차단 이슈 `모터 발열`, 리스크 `모터 공급 지연`(4×3=12).
  - `NPD-002` (`센서 하우징`): `PLAN` 게이트의 필수 산출물 `센서 사양서`가 `qa` 결재 대기 중.
- **PDM 범위 1건 (`PDM-001`, `구동 모듈 설계`)**:
  - 품목 4건: `ACT-100`(구동 모듈), `ACT-110`(모터 하우징), `ACT-120`(구동 기어), `ACT-130`(고정 볼트)
  - 2단계 EBOM: `ACT-100` → `ACT-110`·`ACT-130`, `ACT-110` → `ACT-120`·`ACT-130`
  - 문서 1건: `DOC-001`(구동 모듈 설계 사양서, 로컬 Vault 활성화 시)
  - ECO 1건: `ECO-001`(구동 모듈 설계 변경)

## 4. 처음 열어볼 때 추천 체험 시나리오

### 시나리오 A: 대기 중인 결재 처리 (`qa`)

1. 오른쪽 위에서 사용자를 **`이품질 QA (qa)`** 로 바꿉니다.
2. 대시보드에서 **내 결재 대기** 카드를 누르거나 왼쪽 메뉴의 **결재함**으로 이동합니다.
3. `NPD-002`의 `센서 사양서` 결재를 선택해 순차 결재선과 의견을 확인한 뒤 **승인** 또는 **반려**(사유 입력)를 눌러 봅니다.

![공통 순차 결재함 — 이품질 QA 결재 대기 목록과 상세](../images/approvals-inbox.png)

### 시나리오 B: 프로젝트 게이트 통과 조건 확인과 해결 (`pm` → `engineer` → `qa`)

1. **`박프로 PM (pm)`** 으로 전환해 `NPD-001` 프로젝트의 **게이트 보드** 탭을 엽니다.
2. `기획 (PLAN)` 게이트에서 **조건 재확인**을 누르면 필수 산출물 미승인(`요구사항서`)과 미해결 차단 이슈(`모터 발열`) 때문에 통과가 막혀 있는 것을 볼 수 있습니다.
3. **`김설계 엔지니어 (engineer)`** 로 전환해 `산출물` 탭에서 `요구사항서` v1을 결재 상신(`qa` 지정)하고, `이슈 / 리스크` 탭에서 `모터 발열`을 `해결됨`으로 바꿉니다.
4. **`이품질 QA (qa)`** 로 전환해 결재함에서 `요구사항서`를 승인합니다.
5. 다시 **`박프로 PM (pm)`** 으로 돌아와 `기획 (PLAN)` 게이트를 상신하고 결재자가 승인하면 `설계 (DESIGN)` 게이트가 열리고 `PLAN` 게이트에 기준선이 고정됩니다.

![NPD-001 게이트 보드 — 통과 조건 점검과 미충족 항목 안내](../images/gate-board.png)

### 시나리오 C: PDM 품목·EBOM → ECO 발행 → ECN·MBOM 체험 (`engineer` → `qa`)

1. **`김설계 엔지니어 (engineer)`** 로 전환해 왼쪽 메뉴 **PDM → 품목**과 **BOM**에서 `ACT-100` 구동 모듈의 2단계 EBOM 트리를 확인합니다.
2. **PDM → ECO**에서 `ECO-001`을 선택해 `ACT-100`~`ACT-130` 품목과 `ACT-110`·`ACT-100` EBOM을 변경 대상으로 추가·저장하고, **변경 영향** 패널을 확인한 뒤 `qa`를 결재자로 지정해 상신합니다.
3. **`이품질 QA (qa)`** 로 전환해 결재함에서 저장된 변경 영향 근거를 확인하고 승인합니다.
4. **PDM → ECN**에서 자동 생성된 불변 ECN을 확인하고, 다시 **`engineer`** 로 **PDM → BOM**에서 발행된 `ACT-100` EBOM을 원본으로 새 **MBOM**을 만들어 행 분할·원본 대응을 체험해 볼 수 있습니다.

| 다단계 EBOM 트리 (`ACT-100`) | 설계 변경 (`ECO-001`) 및 변경 영향 |
|---|---|
| ![ACT-100 2단계 EBOM 트리와 선택 행 상세](../images/pdm-bom.png) | ![ECO-001 변경 대상 목록과 변경 영향 미리보기](../images/pdm-eco.png) |

### 시나리오 D: 관리자 화면 체험 (`admin`)

1. **`시스템 관리자 (admin)`** 으로 전환하면 왼쪽 메뉴 하단에 **관리자**(사용자 · 변경 기록 · 운영·모니터링 · 캐시 관리 · 공통 코드 · 시스템 설정 · 권한 매트릭스 · 채번 규칙) 메뉴가 나타납니다.
2. **사용자** 화면에서 새 사용자를 추가하거나, 기존 사용자의 **관리** 버튼을 눌러 비활성화 전 **남은 일** 요약과 시스템 역할 변경 흐름을 확인합니다.
3. **변경 기록** 탭에서 방금 수행한 관리자 작업이 기록된 것과 감사 검색·CSV 내보내기를 확인하고, 필요에 따라 **운영·모니터링**, **캐시 관리**, **공통 코드**, **시스템 설정**, **권한 매트릭스**, **채번 규칙** 탭도 둘러봅니다.

![관리자 변경 기록 및 감사 검색 화면](../images/admin-audit.png)

### 시나리오 E: Swagger UI로 API 직접 호출

백엔드를 `bootRun`(`local` 또는 `test` 프로파일)으로 띄운 상태에서 **`http://127.0.0.1:8080/swagger-ui`** 를 엽니다.

- 화면 위쪽 **Select a definition**에서 PMS(`docs/openapi.yaml`)와 PDM(`docs/pdm/openapi.yaml`) 명세를 전환할 수 있습니다(공통·확장 API인 `docs/common/*.yaml`은 Swagger UI에 포함되지 않으며 저장소에서 직접 봅니다).
- 호출 전에 **Authorize**를 눌러 데모 계정 login(예: `pm`)을 입력합니다.
- 쓰기 API의 `If-Match` 헤더에는 마지막으로 조회한 `projectVersion`(PDM은 `scopeVersion`)을 큰따옴표까지 포함해 넣습니다(예: `"12"`).

## 5. 자주 막히는 문제 해결

### 1) 백엔드 실행 시 데이터소스 오류로 바로 종료되는 경우

`--spring.profiles.active=local`을 빠뜨리면 기본 설정(`application.yml`)에 DB가 없어 기동이 의도적으로 실패합니다. 반드시 프로파일(`local` 등)을 지정해 실행하세요.

### 2) Java 버전 오류 (컴파일·실행 실패)

이 프로젝트는 **Java 21**이 필요합니다. `java -version`이 21이 아니라면 `JAVA_HOME`을 JDK 21 경로로 맞춘 뒤 다시 실행하세요.

- macOS 예시: `export JAVA_HOME=$(/usr/libexec/java_home -v 21)`

### 3) 화면에 "데모 전환 비활성"이 뜨거나 API가 `401`을 반환하는 경우

백엔드를 띄울 때 `PLM_DEMO=true`가 빠졌거나 다른 셸 창에서 설정해 적용되지 않았을 수 있습니다. 백엔드 실행 명령과 같은 셸에서 `PLM_DEMO=true`와 `PLM_SEED=true`를 함께 지정해 다시 시작하세요.

### 4) 포트 충돌 (`8080` 또는 `5173` 이미 사용 중)

- 백엔드: 이미 띄워 둔 서버가 있다면 종료하거나 `--args='--spring.profiles.active=local --server.port=8081'`처럼 포트를 바꿀 수 있습니다(단, Vite 프록시 기본값은 `8080`입니다).
- 프론트엔드: `frontend/vite.config.ts`에 `strictPort: true`가 설정되어 있어 `5173` 포트가 사용 중이면 다른 포트로 넘어가지 않고 종료됩니다. `5173`을 쓰는 프로세스를 종료한 뒤 다시 실행하세요.

### 5) 데모 데이터를 처음 상태로 되돌리고 싶을 때

백엔드 서버를 종료한 뒤 저장소 루트의 `.local/plm-studio*` DB 파일과 `.local/vault` 폴더를 삭제하고 `PLM_DEMO=true PLM_SEED=true`로 다시 실행하면 초기 데모 데이터가 새로 생성됩니다.
