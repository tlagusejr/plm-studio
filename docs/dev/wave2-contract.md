# Wave 2 구현 계약 (1차 PMS 기준)

> **역사적 구현 계약 문서**
> 이 문서는 이전 저장소 루트 [README.md](../../README.md)에 있던 `Wave 2 구현 계약` 절을 내용 유실 없이 분리해 보존한 문서입니다.
> 1차 PMS(W1·W2·W3 병렬 구현) 시점의 계약이며, 현재 저장소 전체의 작업 규칙과 PDM·후속 기능 계약은 [AGENTS.md](../../AGENTS.md), [내부·개발 문서 안내](README.md), [PDM 2차 공통 계약](../pdm/CONTRACT.md)을 함께 참고하세요.

---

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
