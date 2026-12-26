# plm-studio

신제품 개발(NPD) 프로젝트의 **PMS(프로젝트·게이트·WBS·산출물·이슈/리스크)** 와 **PDM(품목·BOM/MBOM·문서·설계 변경)**, 그리고 두 영역을 잇는 **공통 순차 결재함·관리자 기능**을 제공하는 PLM 애플리케이션입니다.

## 주요 기능

| 영역 | 현재 구현된 기능 (`main` 기준) |
|---|---|
| **PMS (프로젝트 관리)** | 대시보드(진행 중 프로젝트·지연 작업·차단 티켓·내 결재 대기), 프로젝트 생성·기간/멤버/소유자 관리, 4단계 게이트(기획→설계→검증→출시) 보드와 통과 조건 점검·기준선 고정(산출물 + PDM 품목/BOM 개정), WBS 트리·간트·FS 의존선·가중 진척률 자동 집계, 산출물 개정·이력, 이슈/리스크(발생확률×영향도·게이트 차단 지정) |
| **PDM (제품 데이터)** | PDM 범위(Scope)·역할(`MANAGER`/`EDITOR`/`APPROVER`/`VIEWER`)·소유자 변경 규칙, 품목 마스터·개정(`A.1`, `A.2`, `B.1`)·역조회(Where-Used)·문서 Vault의 PDF/STEP 첨부(PDF 미리보기·다운로드, STEP 다운로드), 문서 마스터·체크아웃/체크인·버전별 불변 파일(최대 20 MiB, 로컬 금고 또는 선택형 공유 볼륨) |
| **BOM · MBOM · 설계 변경** | 다단계 EBOM 편집·경로별 전개·개정 비교·엑셀(`.xlsx`) 내보내기, 발행 EBOM 기반 MBOM 생성·행 대응(분할/병합)·원본 EBOM 대비 변경 비교, ECR(변경 요청·상신 이력)→ECO(변경 대상 고정·변경 영향 미리보기 및 스냅샷 근거·MBOM 경고·일괄 발행)→ECN(불변 변경 통지), `If-Match` 기반 버전 충돌 보호 및 회복 |
| **공통 결재함** | PMS(게이트·산출물)와 PDM(ECR·ECO)을 한 화면에서 처리하는 순차 결재선(내 결재 대기 / 내 상신), 승인·반려(사유 필수)·회수, 결재 시점 ECO 변경 영향 근거·MBOM 경고 확인 |
| **관리자 (`ADMIN`)** | 사용자 목록 조회·검색·추가, 시스템 역할(`USER`/`ADMIN`) 변경, 비활성화 전 남은 일(유일 관리자·결재·체크아웃·소유/담당 항목) 확인 및 비활성화·재활성화, 관리자 변경 기록(최근 200건) 조회 |

> **보류·미구현 항목**
> - **3D/STEP 인터랙티브 뷰어**: 기술 조사만 마쳤으며 현재 보류 중입니다. 지금은 품목 개정에 문서 Vault의 STEP 파일을 첨부해 내려받는 기능만 제공합니다.
> - **SSO·외부 객체 저장소·실제 운영 배포**는 아직 검증하지 않았습니다. `prod`는 세션 로그인과 쓰기 CSRF 검사를 지원하며 미인증 요청에는 `401`을 반환합니다. [전용 공유 볼륨](docs/guide/operations.md#shared-volume)은 별도로 설정해야 합니다.

자세한 기능 설명과 제한 사항은 [기능 안내](docs/guide/features.md)를 참고하세요.

## 모듈 구조

| 모듈 | 책임 |
|---|---|
| `plm-core` | 사용자, 순차 결재 엔진, 리비전·파일 메타, 불변 Baseline, 모듈 링크, 감사 로그, 확장 SPI |
| `pms` | PMS 공용 포트(`studio.plm.pms.api`), 프로젝트·게이트·WBS·산출물·이슈/리스크 |
| `pdm` | PDM 공용 포트(`studio.plm.pdm.api`), PDM 범위, 품목·EBOM/MBOM·문서 Vault·설계 변경(ECR/ECO/ECN) |
| `plm-app` | Spring Boot 실행 진입점, 공통 결재함·관리자 API·오류·인증, 프로파일, 통합 테스트(`bootJar` 생성 모듈) |
| `frontend` | React + TypeScript + Vite 화면 (IBM Carbon 스타일, Vitest·Playwright 테스트) |

## 빠른 시작 (로컬 데모)

### 사전 요구사항

- **Java 21** (백엔드 빌드·실행)
- **Node.js 24** (프론트엔드 개발 서버·빌드; CI 기준 버전)

### 1. 백엔드 실행 (포트 `8080`)

파일 기반 H2 DB(`.local/plm-studio.mv.db`)와 로컬 문서 저장소(`.local/vault`), 데모 계정·샘플 데이터를 함께 띄웁니다. 저장소 루트에서 실행하세요.

**macOS / Linux (zsh · bash)**

```bash
PLM_DEMO=true PLM_SEED=true ./gradlew :plm-app:bootRun --args='--spring.profiles.active=local'
```

**Windows (PowerShell)**

```powershell
$env:PLM_DEMO='true'; $env:PLM_SEED='true'
.\gradlew.bat :plm-app:bootRun --args='--spring.profiles.active=local'
```

### 2. 프론트엔드 실행 (포트 `5173`)

새 터미널을 열어 `frontend/` 디렉터리에서 실행합니다. Vite 개발 서버가 `/api` 요청을 `http://127.0.0.1:8080`으로 자동 프록시합니다.

**macOS / Linux · Windows 공통**

```bash
cd frontend
npm ci
npm run dev
```

### 3. 접속 주소

| 용도 | 주소 | 비고 |
|---|---|---|
| 웹 화면 (프론트엔드) | `http://127.0.0.1:5173` | 처음 열면 `pm` 계정으로 시작, 오른쪽 위에서 데모 사용자 전환 |
| API 서버 (백엔드) | `http://127.0.0.1:8080` | `local` 프로파일은 `127.0.0.1`에만 바인딩 |
| Swagger UI | `http://127.0.0.1:8080/swagger-ui` | `bootRun`의 `local`·`test` 프로파일 전용(`bootJar`에는 미포함). 위쪽 *Select a definition*에서 PMS(`docs/openapi.yaml`)와 PDM(`docs/pdm/openapi.yaml`) 전환 |

### 4. 데모 계정

데모 모드에서는 웹 화면 오른쪽 위 선택 상자나 HTTP 헤더 `X-Demo-User: <login>`으로 사용자를 전환합니다.

| login | 표시 이름 | 시스템 역할 | 데모 프로젝트 (`NPD-001`·`NPD-002`) | 데모 PDM 범위 (`PDM-001`) |
|---|---|---|---|---|
| `admin` | 시스템 관리자 | `ADMIN` | 전체 조회(비멤버 쓰기 불가) | 전체 조회(비멤버 쓰기 불가) |
| `pm` | 박프로 PM | `USER` | `PM` (소유자) | `MANAGER` (소유자) |
| `engineer` | 김설계 엔지니어 | `USER` | `MEMBER` (담당자) | `EDITOR` (편집자, 데모 품목·BOM·문서·ECO 소유자) |
| `qa` | 이품질 QA | `USER` | `APPROVER` (결재자, `NPD-002` 결재 대기) | `APPROVER` (결재자) |
| `director` | 최이사 개발총괄 | `USER` | `APPROVER` (결재자) | `APPROVER` (결재자) |
| `viewer` | 정조회 열람자 | `USER` | `VIEWER` (조회 전용) | `VIEWER` (조회 전용) |
| `outsider` | 한외부 비멤버 | `USER` | 미소속 (접근 차단 확인용) | 미소속 (접근 차단 확인용) |

설치 문제 해결, 추천 체험 시나리오, 프로파일별 실행 방법은 [빠른 시작·체험 가이드](docs/guide/quickstart.md)에서 확인하세요.

## 문서 안내

이 저장소의 문서는 **사람이 읽는 문서**와 **개발자·AI 에이전트 참조 문서**로 나누어 관리합니다.

### 사람이 읽는 문서 (`docs/guide/`)

오너, 사용자, 운영자가 제품 기능·실행 방법·배포 준비 사항을 이해하기 위한 문서입니다.

- [사람용 문서 안내 (`docs/guide/README.md`)](docs/guide/README.md) — 읽는 순서와 목차
- [기능 안내 (`docs/guide/features.md`)](docs/guide/features.md) — PMS, PDM, MBOM, 결재함, 관리자 기능과 현재 제한·보류 항목
- [빠른 시작·체험 가이드 (`docs/guide/quickstart.md`)](docs/guide/quickstart.md) — OS별 실행법, 데모 계정·시나리오, 자주 막히는 문제 해결
- [운영·배포 준비 안내 (`docs/guide/operations.md`)](docs/guide/operations.md) — 프로파일(`local`/`test`/`mysql`/`prod`), MySQL 준비(`verifyMysqlTestXml`), 배포 전 점검 요약

### 개발자·AI 에이전트 참조 문서

구현 규칙, 아키텍처·HTTP·화면 계약, 마이그레이션·테스트 기준선, CI 게이트를 다루는 내부 문서입니다. 전체 목록과 분류는 [내부·개발 문서 안내 (`docs/dev/README.md`)](docs/dev/README.md)에서 볼 수 있습니다.

- **에이전트·협업 규칙**: [AGENTS.md](AGENTS.md), [CLAUDE.md](CLAUDE.md), [docs/BRANCHING.md](docs/BRANCHING.md)
- **설계·UI 기준**: [docs/DESIGN-v1.2.md](docs/DESIGN-v1.2.md) (1차 설계 확정본), [DESIGN.md](DESIGN.md) (Carbon 디자인 토큰), [docs/gate-pdm-baseline.md](docs/gate-pdm-baseline.md) (게이트 PDM 기준선 설계)
- **PDM·내부 구현 계약**: [docs/pdm/CONTRACT.md](docs/pdm/CONTRACT.md), [docs/pdm/ui-contract.md](docs/pdm/ui-contract.md), [docs/pdm/mbom.md](docs/pdm/mbom.md), [docs/dev/wave2-contract.md](docs/dev/wave2-contract.md) (이전 `README.md`에서 분리한 Wave 2 구현 계약)
- **HTTP API 명세**: [docs/openapi.yaml](docs/openapi.yaml) (PMS·공통·관리자), [docs/pdm/openapi.yaml](docs/pdm/openapi.yaml) (PDM)
- **배포·데이터 점검 절차**: [docs/bootjar-smoke.md](docs/bootjar-smoke.md), [docs/predeploy-checks.md](docs/predeploy-checks.md), [docs/pdm/owner-change-rule-deploy.md](docs/pdm/owner-change-rule-deploy.md)

## 검증 요약

개발·PR 검증의 전체 명령과 기준선 규칙은 [docs/dev/README.md](docs/dev/README.md)와 [AGENTS.md](AGENTS.md)를 참고하세요.

```bash
# 전체 테스트와 기준선 + bootJar 검증 (Windows PowerShell은 .\gradlew.bat)
./gradlew clean check :plm-app:bootJar --warning-mode all

# 실제 MySQL 8.0 계약 테스트 (전용 스키마 plm_test, DB_URL·DB_USER·DB_PASSWORD 필요)
# 주의: 테스트가 지정한 plm_test 스키마를 비우므로 운영·공유 DB에는 절대 실행하지 마세요.
./gradlew verifyMysqlTestXml
```

> **주의**: MySQL 계약 테스트(`verifyMysqlTestXml`, `:plm-app:testMysql`)는 지정한 `plm_test` 스키마를 비웁니다. 반드시 일회용 테스트 전용 스키마에만 연결하고 운영·공유 DB에는 실행하지 마세요.

H2 테스트 결과는 MySQL 검증을 대신하지 않습니다. CI의 `mysql-8.0` 작업이 PR과 `main`마다 MySQL 8.0.40 빈 스키마에서 `:plm-app:testMysql`을 실행합니다.
