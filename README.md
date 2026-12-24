# plm-studio

NPD 프로젝트의 WBS·게이트·산출물·결재·이슈를 다루는 PLM이다. 1차는 PMS이고 2차로 PDM(품목·BOM·문서·설계 변경)을 더했다. 설계는 [docs/DESIGN-v1.2.md](docs/DESIGN-v1.2.md), HTTP 계약은 [docs/openapi.yaml](docs/openapi.yaml)이 기준이다. PDM은 [docs/pdm/CONTRACT.md](docs/pdm/CONTRACT.md)와 [docs/pdm/openapi.yaml](docs/pdm/openapi.yaml)을 따른다.

| 모듈 | 책임 |
|---|---|
| `plm-core` | 사용자, 순차 결재 엔진, 리비전·파일 메타, Baseline, 모듈 링크, 감사, SPI |
| `pms` | 공용 포트(`studio.plm.pms.api`)와 프로젝트·게이트·WBS·산출물·티켓 |
| `pdm` | 공용 포트(`studio.plm.pdm.api`), PDM 접근 범위, 품목·BOM·문서·설계 변경(ECR/ECO) |
| `plm-app` | 실행 진입점, 공통 결재함·오류·인증, 프로파일, 통합 테스트. `bootJar`는 여기만 만든다 |
| `frontend` | React 화면 |

## 실행

Java 21이 필요하다. 명령은 Windows PowerShell에서 저장소 루트 기준이다.

```powershell
$env:PLM_DEMO='true'; $env:PLM_SEED='true'
.\gradlew.bat :plm-app:bootRun --args='--spring.profiles.active=local'
```

데이터는 `.local/plm-studio.mv.db`에 남는다. 프로파일을 지정하지 않으면 데이터소스가 없어 기동이 실패한다.

| 프로파일 | DB | 데모 |
|---|---|---|
| `local` | 파일 H2 | `PLM_DEMO`, `PLM_SEED`로 켬 |
| `test` | 컨텍스트별 메모리 H2 | `PLM_DEMO`, `PLM_SEED`로 켬 |
| `mysql` | `DB_URL`, `DB_USER`, `DB_PASSWORD` | 꺼짐 |
| `prod` | `mysql` 자동 포함 | 켜면 기동 거부. 운영 인증 연동 전까지 보호 API는 401 |

데모 모드에서는 `X-Demo-User: pm`처럼 login을 헤더로 보낸다. 계정은 admin, pm, engineer, qa, director, viewer, outsider다.

**Swagger UI**

위 명령으로 띄운 뒤 <http://127.0.0.1:8080/swagger-ui>를 연다. `docs/openapi.yaml`(PMS)과 `docs/pdm/openapi.yaml`(PDM)을 그대로 보여 주며 위쪽 Select a definition에서 바꿔 고른다.

- 호출하려면 **Authorize**에 데모 계정 login(예: `pm`)을 넣는다.
- 쓰기의 `If-Match`에는 마지막으로 조회한 `projectVersion`(PDM은 `scopeVersion`)을 큰따옴표까지 넣는다(예: `"12"`).
- `bootRun`의 `local`·`test` 프로파일에서만 열린다. `bootJar`에는 화면과 명세를 넣지 않으며, 만들 때마다 자동으로 확인한다. 띄워서 확인하는 절차는 [docs/bootjar-smoke.md](docs/bootjar-smoke.md)에 있다. 명세를 고치면 다시 띄워야 반영된다.

## 검증

```powershell
# W1 단독 커밋
.\gradlew.bat :plm-core:test :pms:compileKotlin :pms:compileTestFixturesKotlin :plm-app:test --tests "studio.plm.ArchitectureRulesTest" --tests "studio.plm.it.core.*" --warning-mode all
.\gradlew.bat verifyTestBaseline -PtestBaselineStage=wave1

# 통합 커밋: 전체 테스트와 docs/test-baseline.json 기준선
.\gradlew.bat clean check :plm-app:bootJar --warning-mode all

# 2차 게이트 전체: SQL 불변, 결과 건수, 프런트 테스트·빌드 (통합 단계는 E2E 포함). Python 3.12 이상이 필요하다
python tools/gates/integration.py --stage wave1

# 실제 MySQL 8.0의 전용 스키마 plm_test (첫 테스트가 이 스키마를 비운다)
.\gradlew.bat verifyMysqlTestXml
```

`check`의 기본 기준선은 통합 커밋용이라 W2·W3 구현이 없는 커밋에서는 실패한다. H2 결과는 MySQL 검증을 대신하지 않는다.

CI의 `mysql-8.0`이 PR과 `main`마다 MySQL 8.0.40의 빈 스키마에서 `:plm-app:testMysql`을 실행한다. 머지하려면 성공해야 한다. 실제 운영 DB와 운영 배포는 아직 확인하지 않았다.

## Wave 2 구현 계약

공용 포트와 DTO는 `studio.plm.pms.api`에 있고 W1만 바꾼다.

**컨트롤러**

- `actor: Actor`와 `expected: ExpectedVersion`을 파라미터로 받으면 인증 사용자와 If-Match 값이 주입된다.
- 업무 오류는 `PlmException`으로 던진다. 형식 변환과 락·중복 예외 매핑은 `GlobalExceptionHandler`가 한다.
- 목록은 `ProjectItemsResponse`, 쓰기 성공은 `ProjectWriteResponse`, 결재 결과는 `ApprovalResponse`를 쓴다.

**쓰기 트랜잭션**

1. 별도 프록시 빈의 `@Transactional` 메서드에서 `ProjectAccess.lockForWrite`를 가장 먼저 호출한다.
2. 검증하고 바꾼 뒤 `finishWrite`를 한 번 호출해 새 `projectVersion`을 돌려준다.
3. `ApprovalEngine`, `RevisionService`의 쓰기, `AuditLogService.record`, `GatePassChain`은 호출자의 트랜잭션을 요구한다(MANDATORY).

**W2가 등록할 빈**: `ProjectAccess`, `GateAccess`, `ApprovalDecisionHandler`(PMS), GATE용 `ApprovalTargetHandler`, `DemoContributor`(`@Order(20)`)

- 최종 승인: `GatePassChain.pass` → 반환된 `baselineId`를 `pms_gate`에 연결 → `GatePassedEventPublisher.publish`. `core_baseline*`은 직접 저장하지 않는다.
- 결재함의 PMS 권한·버전은 `PmsApprovalScopeReader`가 `ProjectAccess.findReadable`로 얻는다. 별도 구현은 필요 없다.

**W3가 등록할 빈**: `QualityRead`, `RevisionScheme`(module=`PMS`), DELIVERABLE용 `ApprovalTargetHandler`, `DemoContributor`(`@Order(30)`)

- 리비전과 파일 메타는 `RevisionService`로만 만들고 바꾼다. 응답 status는 `DeliverableStatus.from`으로 매핑한다.

**SQL·엔티티**

- FK 대상 키(모두 `VARCHAR(36)`): `core_user.id`, `core_approval_request.id`, `core_revision.id`, `core_baseline.id`
- 마이그레이션 위치는 `pms/src/main/resources/db/migration/pms`이고 버전은 `202612220100`보다 커야 한다.
- 가변 엔티티는 `VersionedEntity`를 상속한다. enum 열에는 `@Enumerated(EnumType.STRING)`과 `@JdbcTypeCode(SqlTypes.VARCHAR)`를 함께 붙여 MySQL 네이티브 ENUM 매핑을 막는다.
- 기록 시각은 `clock.nowUtc()`, 지연 기준일은 `BusinessCalendar.today()`를 한 요청에서 한 번 구해 쓴다.

**테스트**

- `:pms` 슬라이스는 `PmsTestConfiguration`의 주석 예시를 따른다. `@EnablePmsPortFakes`는 실제 빈이 없는 포트만 fake로 채운다.
- 통합 테스트(`it.project`, `it.quality`)는 `PlmStudioApplication`과 `test` 프로파일로 실제 빈을 쓴다.
- `@Import(SqlCaptureConfiguration::class)`로 SQL 순서·건수를, `@EnableApprovalScopeProbe`로 결재 선조회와 잠금 사이의 장벽을 만든다.
