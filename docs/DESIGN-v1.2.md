# plm-studio 1차 설계 v1.2 착수 확정본 · 2026-12-22

대상은 `plm-studio` 로컬 Git 저장소다. 1차 성공 기준은 NPD 프로젝트를 만들고 WBS를 편성한 뒤, 산출물 반려·개정·승인과 블로커 해소를 거쳐 다음 단계로 이동하는 흐름이 실제 API와 화면에서 이어지는 것이다. 실제 PDM CRUD, 외부 인증·메일, 파일 전송·저장, 푸시·PR 생성·배포는 제외한다.

## 1. 모듈과 확장

| 경로 | 책임 |
|---|---|
| 루트 settings.gradle.kts, build.gradle.kts, gradle/ 및 wrapper | Gradle 8.13, Java 21 toolchain, Kotlin 2.1.x와 Spring Boot 3.4.x 패치 번호를 한 곳에 고정. Spring Data JPA, Validation, Jackson Kotlin, Flyway, JUnit 5 버전 정렬 |
| plm-core/ · 패키지 studio.plm.core | Actor, 사용자, 권한 오류, 승인 엔진, 리비전·파일 메타, 불변 Baseline, 참조·감사, 게이트·결재 대상·참조 해석 SPI. 프로젝트·PDM 엔티티 의존 없음 |
| pms/ · studio.plm.pms | api 공용 포트, project, gate, wbs, delivery, tracker. PMS 결재 처리 빈을 등록하고 core에만 의존 |
| plm-app/ · studio.plm | 실행 진입점, 공통 결재함 HTTP 컨트롤러, 웹·프로파일 설정, DB 드라이버, Flyway 위치, MockMvc 통합 테스트. core와 pms 조립. bootJar는 여기만 생성 |
| frontend/ | Vite + React + TS + Tailwind. src/shell, api, features/pms, slots/pdm, tests, e2e |

Kotlin JVM·spring·jpa·allopen 플러그인 적용. allOpen 대상으로 jakarta.persistence.Entity, MappedSuperclass, Embeddable 명시. JPA 엔티티는 일반 class, 지연 연관관계를 equals/toString에 넣지 않는다. DTO만 data class로 노출한다. OSIV off, ddl-auto=validate. 업무 서비스가 트랜잭션 경계를 소유한다.

**W1 기준선**

- `gradle/libs.versions.toml`에 Kotlin 2.1.x와 Spring Boot 3.4.x의 정확한 패치 버전, flyway-core와 flyway-mysql의 동일 버전, ArchUnit 버전을 고정한다. Kotlin 플러그인과 Boot 의존성 관리의 `kotlin.version`은 같은 카탈로그 값을 쓴다. 범위 버전과 워커별 재정의는 금지한다.
- `:plm-app:test`에 ArchUnit을 Spring 컨텍스트가 필요 없는 일반 JUnit 5 테스트로 분리해 포함한다. `studio.plm.core..`에서 pms·pdm·앱으로의 역의존, pms ↔ pdm의 양방향 직접 의존을 금지한다. 1차에도 core와 pms 패키지를 실제 검사하고 pdm 발신 규칙만 해당 패키지가 생기면 활성화한다.
- `:plm-core`와 `:pms`는 각각 test 소스에만 `@SpringBootConfiguration` + `@EnableAutoConfiguration`을 둔다. `@DataJpaTest`에서 `@ContextConfiguration(classes = […])`로 해당 구성을 지정하고 대상 엔티티·저장소를 명시한다. `@AutoConfigureTestDatabase(replace = NONE)`으로 test URL을 유지한다. 실행 모듈 의존성을 추가하지 않는다.
- DB 기록 시각은 UTC `Clock.systemUTC()`의 `clock.instant()`로 유지한다. 대시보드 지연 판정의 기준일만 설정 가능한 `ZoneId`(기본 `Asia/Seoul`)로 계산한다. `today = LocalDate.now(clock.withZone(zoneId))`를 한 요청에서 한 번 구한다. 테스트는 고정 Clock을 주입한다.
- core의 가변 엔티티 기반 클래스 `VersionedEntity`는 `@MappedSuperclass`와 `@Version var version: Long? = null`을 사용한다. 신규 UUID 엔티티의 버전을 0으로 초기화하지 않는다. 저장 후 DB 버전은 NOT NULL이다.
- 불변 `core_audit_log`, `core_baseline`은 `ImmutableEntity<String>`을 통해 `Persistable<String>`을 구현한다. 복합 PK인 `core_baseline_item`은 해당 키 타입의 `ImmutableEntity<ID>`와 `Persistable<ID>`를 사용한다. 이 기반 클래스는 `@Transient` 신규 플래그로 `isNew()`에 처음 true를 반환하고 `@PostPersist`와 `@PostLoad`에서 false로 전환한다. 세 테이블에 version 열을 두지 않는다.
- 준비 SQL과 FK 대상 생성을 제외하고 각 신규 엔티티 한 건의 `saveAndFlush` 구간에서 SELECT 0건·INSERT 1건을 검증한다. 가변 UUID, 불변 UUID, 불변 복합 PK를 각각 검사한다.

**확장 계약** — 2차에 `:pdm → :plm-core`, `:plm-app → :pdm`만 추가한다. ExternalArtifactRef(module,entityType,entityId,revisionId?)에서 ID는 불투명 문자열이다. PMS와 PDM 사이에 직접 FK·조인을 두지 않는다.

- core의 `ObjectRefResolver` SPI는 대상 모듈별로 등록한다. 링크 작성 및 해석 시 대상 존재·행위자 접근권한과 지정 리비전의 소속을 확인한다. LATEST는 해석 시점의 최신본, PINNED는 저장한 revisionId만 허용한다. 대상 부재·권한 거부 시 최신본으로 대체하지 않는다. 미등록 PDM(PART/BOM/DOC/ECO)은 참조를 노출하지 않고 신규 연결을 막는다.
- core의 `RevisionScheme`은 모듈별 다음 (revisionLabel, iteration)을 결정한다. PMS는 (v1,1), (v2,1) 순서이며 기존 API의 revNo는 라벨의 정수부다. PDM은 (A,1), (A,2), (B,1) 등 별도 체계를 등록할 수 있다. 문자열 정렬로 최신본을 추측하지 않는다.
- **결재함과 결정 경로** — W1이 plm-app의 GET /approvals, GET /approvals/{id}, POST /approvals/{id}/{approve,reject,withdraw}와 plm-core의 조회·비트랜잭션 라우터를 맡는다. 조회는 scope별 권한을 적용한다. 결정은 core의 `ApprovalDecisionHandler` SPI로 scope 모듈의 쓰기 서비스에 위임한다. W2의 PMS 구현이 프로젝트 잠금·권한·버전을 확인한 뒤 공통 엔진을 호출한다. PDM은 별도 구현을 등록한다. 공통 경로에 프로젝트 전용 선행 잠금이나 유형별 분기를 넣지 않는다.
- **결재 대상 전이** — core 엔진은 `ApprovalTargetHandler` 빈 중 `supports(subjectType)`이 참인 하나를 선택한다. 미등록·중복이면 상태 변경을 중단한다. 대상 유형은 모듈로 구분한다. `onSubmitted`, `onApproved`(최종 승인만), `onRejected`, `onWithdrawn`은 해당 전이 시 엔진과 같은 트랜잭션에서 한 번 실행한다. 실패하면 결재 단계와 대상 변경을 함께 롤백한다. 향후 PDM의 EcoApprovalHandler는 같은 트랜잭션에서 여러 객체를 일괄 릴리스할 수 있다.

**게이트 통과 순서**

1. PMS 기본 검사는 항상 시행한다. core의 `GateVerificationHook.verify(GateContext) → List<Violation>`은 등록 빈이 없어도 동작한다. context는 projectId, gateId, stage, actorId, 승인된 revisionRefs, links의 불변 사본이다. 추가 검증 훅은 읽기 전용이다.
2. 최종 승인 때 `GateApprovalHandler.onApproved`가 같은 쓰기 트랜잭션에서 `GatePassParticipant` 체인을 호출한다. `core_baseline`과 `core_baseline_item` 저장은 W1의 기본 참여자만 수행한다. W2는 반환된 `baselineId`를 `pms_gate.baseline_id`에 연결만 한다. 1차는 기본 참여자만 둔다. 향후 PDM 참여자는 기본 참여자보다 먼저 BOM을 잠금·재검증·동결하고 확정 리비전 참조를 전달한다. 훅·참여자 실패 시 전체를 롤백한다.
3. 연결 후 GatePassedEvent(eventId,projectId,gateId,baselineId,revisionRefs,actorId,occurredAt)를 발행한다. 발행 서비스는 `TransactionSynchronizationManager.isActualTransactionActive()`가 false면 즉시 실패한다. 후속 알림만 `@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)`에서 수행한다. 1차 이벤트는 프로세스 내부 알림용이다. 필수 전달이 필요해지면 outbox와 eventId 중복 방지를 추가한다.

## 2. DB와 업무 규칙

각 모듈 src/main/resources/db/migration/{core,pms,pdm}을 명시적으로 수집한다. 하나의 Flyway 이력에서 `VyyyyMMddHHmm__설명.sql`을 전역 단조 증가 순서로 배정한다. §5의 네 파일로 시작하며 이후 core·pms·pdm 모두 통합 기준선의 최고 버전보다 커야 한다. 같은 분의 중복 번호는 적용 전 조정한다. `outOfOrder=false`를 유지하고 적용된 SQL은 보존한다. 데모 데이터는 별도 초기화 서비스로 넣어 운영 마이그레이션과 격리한다.

단일 ID는 앱이 발급하는 UUID 문자열 VARCHAR(36), 시각은 UTC DATETIME(6)과 `hibernate.jdbc.time_zone=UTC`, 일정은 DATE, enum은 VARCHAR, 가중치는 DECIMAL(10,2)로 통일한다. 가변 행에 version BIGINT NOT NULL, created_at, updated_at을 둔다. 저장·조회·중복 검사·시드·데모 헤더에서 login은 소문자, 프로젝트 code는 대문자로 정규화한다(Locale.ROOT). 정규화한 값에 UNIQUE를 적용한다. H2와 MySQL 공통 SQL을 쓰며 JSON 전용 연산·부분 인덱스를 피한다.

| 테이블 | 주요 열 및 제약 |
|---|---|
| core_user | login UNIQUE, display_name, system_role(ADMIN/USER), active |
| core_approval_request / core_approval_step | request에 subject_ref, scope_ref, requester_id, status, current_seq, submitted_at. step에 request_id, seq, approver_id, status, comment, decided_at. UNIQUE(request_id,seq). 담당자·상태 인덱스 |
| core_revision / core_file_meta | owner_ref, revision_label VARCHAR(32) NOT NULL, iteration INT NOT NULL DEFAULT 1(양수), lifecycle_state VARCHAR(24) NOT NULL, created_by, note, UNIQUE(owner_module,owner_type,owner_id,revision_label,iteration). file에 revision_id FK와 비유니크 인덱스, file_name, size_bytes, sha256. 1차 서비스에서만 프로젝트 잠금 아래 리비전당 메타 1건으로 제한 |
| core_baseline / core_baseline_item | 헤더는 id, scope_ref, label, created_by, created_at. 항목은 baseline_id, object_module, object_type, object_id, revision_id. PK(baseline_id,object_module,object_type,object_id). 헤더와 core_revision을 FK로 참조하며 객체와 리비전 소유자가 일치해야 한다. 두 테이블 모두 생성 후 변경·삭제 금지 |
| core_module_link | source_ref, relation, target_ref, pin_policy VARCHAR(16) NOT NULL. target_revision_id는 nullable이며 LATEST이면 NULL, PINNED이면 NOT NULL인 제약을 DB와 서비스에서 검증한다 |
| core_audit_log | actor_id, scope_ref, subject_ref, action, before_state, after_state, trace_id, occurred_at. scope와 시각 인덱스. 참조는 구성 필드로 저장 |
| pms_project / pms_project_member | code UNIQUE, name, owner_id, start_date, end_date, status, current_seq, change_seq. UNIQUE(project_id,user_id), member_role. owner는 PM 멤버 |
| pms_gate / pms_gate_evidence | UNIQUE(project_id,seq), stage, due_date, status, active_request_id, passed_at, baseline_id VARCHAR(36) NULL FK → core_baseline.id. PASSED일 때만 baseline_id 필수. evidence에 request_id, deliverable_id, revision_id, UNIQUE(request_id,deliverable_id)로 상신 시점 근거 보존 |
| pms_task / pms_task_fs | project_id, parent_id?, title, sort_no, assignee_id, start_date, end_date, weight, progress. (project_id,parent_id,sort_no) 인덱스. FS는 project_id, predecessor_id, successor_id 유일. 부모와 양 끝은 동일 프로젝트 FK 또는 잠금 안에서 검증 |
| pms_deliverable | project_id, gate_id, title, owner_id, required, current_revision_id?, active_request_id?. gate_id와 required 인덱스. core의 리비전 소유 참조와 상호 검증 |
| pms_ticket | project_id, gate_id?, kind, title, description, owner_id, severity, probability?, impact?, due_date, blocking, status. (project_id,status,blocking,gate_id) 인덱스 |

**트랜잭션과 동시성**

- `core_revision.lifecycle_state`는 IN_WORK, IN_REVIEW, RELEASED, REJECTED, OBSOLETE 중 하나다. 1차 PMS 응답 status는 각각 DRAFT, IN_REVIEW, APPROVED, REJECTED로 매핑하고 OBSOLETE는 후속 모듈용으로 예약한다. 별도 상태 열을 중복 저장하지 않는다. RELEASED 행과 파일 메타는 상태를 포함해 불변이다. 변경 시 새 리비전 또는 이터레이션 행을 생성한다.
- 게이트 상신 시 pms_gate_evidence에 검토 근거를 기록한다. 최종 승인 시 §1의 체인을 호출한다. W1 기본 참여자가 저장하는 Baseline은 게이트당 한 건이며 각 PMS/DELIVERABLE 항목의 RELEASED revision_id는 상신 근거와 같아야 한다. W2는 반환된 ID만 연결한다. 결재·스냅샷 생성·연결·통과·다음 단계 개방·감사는 한 트랜잭션이다. 반려·회수·실패 시 Baseline은 남지 않는다. 2·3차에는 새 게이트 통과 시 동일 스냅샷에 BOM·Part 리비전까지 함께 담는다. 이미 고정한 스냅샷에는 추가하지 않는다.
- **쓰기 경계** — 결재 ID로 시작할 때 W1 비트랜잭션 파사드는 쓰기 트랜잭션 밖에서 scope_module과 scope_id만 스칼라 조회한다. 인증 사용자 조회도 밖에서 끝낸다. 읽기 영속성 컨텍스트를 넘기지 않는다. W2의 별도 프록시 빈이 새 쓰기 경계를 열며 기존 프로젝트의 모든 PMS 쓰기에서 첫 업무 SQL은 반드시 `pms_project` PK 단건 `PESSIMISTIC_WRITE`(FOR UPDATE)다. 같은 트랜잭션의 일반 SELECT 선행을 금지한다. 프로젝트 최초 생성은 예외다. `lockForWrite`의 `Project` 엔티티에 EAGER 연관을 금지한다. ID 열 또는 LAZY만 사용하며 잠금 SQL에 fetch join을 넣지 않는다. `core_user` 등 타 테이블을 함께 잠그지 않는지 확인한다.
- 잠금 후 멤버십·하위 소속·대상·request·step·권한·버전을 다시 확인한다. 선조회한 scope와 실제 요청의 연결을 대조하고 최신 블로커와 근거를 다시 읽는다. 잠금 순서는 프로젝트 → 대상 → request → step으로 통일한다. `jakarta.persistence.lock.timeout` 힌트와 §3의 DB별 실제 대기 한도를 함께 설정한다.
- **버전 단일화** — HTTP projectVersion과 If-Match의 유일한 기준은 `pms_project.version`(@Version)이다. 자식만 수정할 때에 한해 finishWrite가 내부 changeSeq를 한 번 올려 루트 UPDATE를 유도한다. changeSeq는 응답·비교에 사용하지 않는다. 루트 자체 변경과 중복 갱신하지 않고, 조회·검증을 끝낸 뒤 변경을 모아 루트 UPDATE 한 번과 flush 후의 @Version을 반환한다. 자식의 @Version은 개별 행 충돌 감지용이다. 실패 시 버전·감사·Baseline을 모두 롤백한다.
- 프로젝트 생성 시 ACTIVE, 기획 → 설계 → 검증 → 출시의 4개 게이트를 만든다. 첫 게이트 OPEN, 나머지 LOCKED. OPEN → IN_REVIEW → PASSED, 반려·회수 시 OPEN. 통과한 단계는 불변이며 다음 단계만 OPEN, 마지막 통과 시 프로젝트 COMPLETED. 취소는 ACTIVE에서만 가능하고 대기 결재가 있으면 409. CANCELLED와 COMPLETED는 읽기 전용이다.
- 게이트 상신과 최종 승인 양쪽에서 현재 단계인지, 필수 산출물이 1개 이상이며 각각 최신 리비전이 APPROVED인지, 해당 단계에 결재 중인 산출물이 없는지, 프로젝트 공통 또는 해당 게이트의 미해결 blocking 티켓이 없는지, 훅 위반이 없는지 확인한다. 최종 승인 시 상신한 필수 목록과 revisionId까지 일치해야 한다. 미충족 시 409 GATE_BLOCKED와 사유 배열을 반환하고 결재는 그대로 둔다. 해당 게이트가 OPEN일 때만 산출물을 생성·변경·상신한다. 게이트 결재 대기 중 티켓 생성·해결은 허용한다. 통과한 단계에 새 티켓 연결 금지.
- WBS는 동일 프로젝트의 트리다. 자기 부모·자손 밑 이동 및 전체 FS 그래프의 순환을 거부한다. FS는 서로 다른 리프 간에만 허용한다. 프로젝트 기간 안에서 시작일 ≤ 종료일, FS는 선행 종료일 < 후행 시작일(달력일 양끝 포함). 선행이 모두 100일 때만 후행 진척을 올릴 수 있다. 선행 진척 하향·일정 변경·링크 추가에서도 기존 후행 제약을 재검증한다. 의존선이 있거나 진척이 0보다 큰 리프의 그룹 전환은 금지한다.
- 프로젝트 기간 PATCH로 범위를 좁힐 때 잠금 후 모든 작업 일정과 미통과 게이트의 dueDate를 함께 재검증한다. 새 시작일~종료일(양끝 포함)을 벗어나면 409와 위반 대상 ID를 반환한다. 작업은 TASK_OUT_OF_RANGE, 게이트는 GATE_DUE_OUT_OF_RANGE로 구분한다. 변경 전체를 거절하고 자동 보정하지 않는다. 미통과 게이트의 dueDate는 PM이 프로젝트 기간 안에서 직접 바꾼다.
- 부모 일정은 자식 최솟값~최댓값, 부모 진척은 Σ(직계 자식 진척×가중치)/Σ가중치다. progress는 리프만 저장한다. 부모 행의 progress는 NULL이며 조회 시 계산한다. 기본 가중치 1, 양수만 허용하므로 동일 가중치는 평균이다. 프로젝트는 최상위 항목으로 같은 계산, 빈 트리는 0이다. 중간 반올림 없이 화면과 API에서만 소수 둘째 자리 HALF_UP. 부모 일정·진척 직접 입력 금지. 이동 시 양쪽 조상 재계산, 마지막 자식을 잃은 부모는 직전 표시 기간과 진척 0인 리프로 복귀한다. 자식 또는 FS가 있는 작업 삭제는 409. 전체 트리와 링크를 일괄 조회해 메모리에서 계산한다.
- 산출물 최초 등록은 빈 슬롯이다. 개정은 새 번호로 DRAFT를 추가하며 과거 파일·내용을 덮어쓰지 않는다. 최신 DRAFT/REJECTED/APPROVED에서 새 개정을 허용하되 대기 중·통과 후에는 금지한다. 최신 DRAFT만 상신해 IN_REVIEW로 전환한다. 최종 승인 APPROVED, 반려 REJECTED 후 새 개정 필요, 회수 DRAFT. 메타는 경로 없는 표시명, 0 이상 byte 수, 소문자 64자리 hex sha256만 받는다. 실파일 다운로드를 표시하지 않는다.
- 공통 결재는 지정 순서대로 한 단계씩 처리한다. 요청 PENDING → APPROVED/REJECTED/WITHDRAWN. 첫 step PENDING, 뒤는 WAITING. 승인 시 다음 단계를 열고 마지막에만 대상 상태를 갱신한다. 반려 사유는 필수, 반려·회수 시 미처리 step은 CANCELLED. 동일 대상의 대기 결재는 하나만 허용한다. 재상신은 새 요청이다. 공통 결재함에서 PMS 결정 핸들러를 거쳐 잠금·권한·대상을 확인한 뒤 core 엔진과 대상 전이를 같은 트랜잭션에서 실행한다. 핸들러를 우회하는 별도 결정 API는 열지 않는다.
- ISSUE/RISK 공통 상태는 OPEN → IN_PROGRESS → RESOLVED → CLOSED, OPEN → RESOLVED 및 RESOLVED → OPEN도 허용한다. OPEN/IN_PROGRESS만 미해결이다. RISK의 probability와 impact는 각각 1~5, 점수는 곱이다. ISSUE에는 둘 다 null. blocking은 PM이 지정한다. 모든 상태 변경과 생성·수정·삭제는 성공 트랜잭션에 감사 1건 이상을 기록하며 메타 외 원문·헤더 비밀값은 제외한다.

## 3. HTTP 계약

**인증·권한과 프로파일**

- 기본 설정은 시드, 데모 헤더, reset API, 디버그 콘솔, H2 콘솔 모두 OFF. local은 파일 H2, test는 격리된 메모리 H2(`jdbc:h2:mem:<고유DB명>;MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=3000`), mysql은 DB_URL/DB_USER/DB_PASSWORD로 실제 MySQL 8.0을 선택한다. prod에는 mysql을 함께 적용하고 H2·데모 활성화를 거부한다. 프로덕션 인증 연동 전에는 보호 API를 401로 닫는다. H2의 MySQL 모드 결과는 H2로만 보고한다.
- `application-mysql.yml`의 `spring.datasource.hikari`에 `connection-init-sql: SET SESSION innodb_lock_wait_timeout=5`를 설정한다. 새 물리 커넥션마다 `@@SESSION.innodb_lock_wait_timeout`이 5초인지 검증한다.
- local/test에서만 PLM_DEMO=true로 데모 사용자 선택 및 헤더를 켠다. 추가로 PLM_SEED=true일 때만 중복 없는 샘플을 넣는다. GET /api/v1/demo/users는 데모에서만 공개하며 꺼지면 404다. 나머지는 X-Demo-User에 login 한 개를 받아 서버가 활성 사용자와 프로젝트 멤버십을 해석한다. 클라이언트가 보낸 역할·작성자 값은 신뢰하지 않는다. 전환 시 열린 편집기를 닫고 진행 중 요청을 취소하며 캐시를 비운 뒤 /me와 현재 화면을 다시 조회한다.
- ADMIN은 생성·전체 조회, 일반 활성 사용자도 프로젝트를 생성하면 해당 PM이 된다. 기존 프로젝트 쓰기는 ADMIN 포함 멤버 역할을 따른다. PM은 프로젝트·멤버·WBS·산출물·티켓 관리와 게이트 상신을 한다. PM은 소유자를 다른 PM에게 넘길 수 있다. 프로젝트 취소는 소유 PM만 가능하며, 소유자가 아닌 PM이 소유자를 바꾸면 취소 권한은 원래 가진 사람에게 남는다. 취소 권한은 그 사람이 직접 넘길 때만 옮겨 간다. MEMBER는 담당 리프의 진척, 본인 산출물 개정·상신, 티켓 등록과 본인 티켓 상태·내용만 수정한다. APPROVER는 자신에게 배정된 현재 단계만 결정, VIEWER는 조회만 가능하다. 상신자는 자신이 올린 대기 요청만 회수한다. 자기결재와 중복 결재자 금지. 대기 결재자·담당자·소유자의 역할 해제는 참조 정리 전 409다. 통과한 단계의 산출물 담당자는 바꿀 수 없는 기록이므로 참조로 세지 않는다. 프로젝트 목록·집계·감사·결재함도 접근 범위로 제한한다.
- 게이트와 산출물의 `submit`은 프로젝트 잠금 후 각 `approverIds`가 활성 사용자이고 해당 프로젝트의 활성 멤버이며 `role=APPROVER`인지 서버에서 확인한다. 한 명이라도 미충족이면 `400 INVALID_INPUT`, `violations[].code=APPROVER_NOT_ELIGIBLE`, `field=approverIds`를 반환한다. 요청·단계·감사 생성과 대상 상태·버전 변경은 없다.

**사용자 관리** — ADMIN은 데모 모드에서 사용자를 추가하고 역할과 활성 여부를 바꾼다. login과 표시 이름 수정, 삭제는 없다. 데모 모드가 꺼지면 다른 보호 API처럼 401이다.

- 쓰기의 첫 SQL은 요청자와 대상의 `core_user` PK 한 건씩을 ID 순서로 잠그는 FOR UPDATE다. 그 앞에 일반 SELECT를 두지 않는다. 잠근 요청자가 활성 ADMIN인지 다시 확인하고(아니면 403) 대상 없음 404 → 버전 409 → 같은 값이면 변경 없이 200 → 자기 자신 409 INVALID_TRANSITION 순으로 확인한다. 자신은 내리거나 비활성화할 수 없으므로 두 ADMIN이 동시에 서로를 내려도 활성 ADMIN이 남는다.
- 403은 대상을 읽기 전에 결정하므로 대상이 있는지 알리지 않는다. 버전은 사용자마다 따로이며 성공한 변경마다 1 오르고, 같은 트랜잭션에서 범위 `CORE/USERS`, 대상 `CORE/USER/{id}`의 감사 USER_CREATED, USER_ROLE_CHANGED, USER_DEACTIVATED, USER_REACTIVATED를 1건 남긴다. 시드가 만든 사용자는 기록하지 않는다.
- 남은 일이 있어도 비활성화를 막지 않는다. `UserWorkService`가 core의 포트 `UserWorkSource`를 구현한 모듈별 빈을 모아 한 REPEATABLE READ 읽기 트랜잭션에서 센다. 건수는 DB가 세고 예시는 묶음마다 최대 5건이다. 한 모듈이라도 실패하면 전체가 500이다.

**공통 형식** — 아래는 /api/v1 기준, P = /projects/{projectId}. JSON camelCase, UUID 문자열, 날짜 YYYY-MM-DD, 시각 UTC ISO-8601. 단건은 객체, 목록은 {items:[...]}. GET 200, 리소스 생성 201, PATCH/PUT/액션/DELETE 200. 프로젝트 내부 조회와 결재함 항목은 projectVersion을 포함한다. 해당 프로젝트의 모든 쓰기(최초 생성 제외)는 If-Match: "숫자"에 그 값을 넣는다. 성공 시 {projectId,projectVersion,result}를 반환하고 삭제의 result는 {id}다. 버전 불일치 시 자동 재시도 없이 새로고침을 안내한다.

| 경로와 메서드 | 입력과 반환 핵심 필드 |
|---|---|
| GET /demo/users, /me, /dashboard | 사용자 id,login,displayName,systemRole. /demo/users의 items는 활성 사용자만이고 inactiveItems는 비활성 사용자의 이름 표시용이다. 대시보드 activeCount,overdueTaskCount,blockingCount,pendingMyCount,projects. 지연은 §1의 today보다 종료일이 이른 미완료 리프 |
| GET/POST /projects, GET/PATCH P, POST P/cancel | 생성 code,name,startDate,endDate,members[{userId,role}]. 생성자가 owner로 자동 등록, code는 영숫자·하이픈 2~32자, 대문자 정규화 후 저장·반환. PATCH는 이름·기간, 취소는 {reason}. 응답 id,code,name,ownerId,status,currentStage,progress,startDate,endDate,myRole,projectVersion |
| GET P/members, PUT/DELETE P/members/{userId} | PUT {role}, 역할 PM/MEMBER/APPROVER/VIEWER. 멤버에 userId,displayName,role 포함 |
| GET P/gates, PATCH P/gates/{g}, GET P/gates/{g}/check, POST P/gates/{g}/submit | gate에 id,seq,stage(PLAN/DESIGN/VERIFY/LAUNCH),status,dueDate,activeRequestId,violations. 초기 dueDate는 프로젝트 기간 4등분의 각 구간 끝 날짜. PATCH는 미통과 게이트의 {dueDate}만 바꾼다. check는 {eligible,violations:[{code,entityId,message}]}. submit은 {approverIds:[…]} 순서대로 1~3명, 결과는 결재 요청 |
| GET P/wbs, POST P/tasks, PATCH/DELETE P/tasks/{t} | 조회 {projectVersion,tasks,dependencies,progress}. 생성 title,parentId?,sortNo,assigneeId,startDate,endDate,weight(기본 1),progress(0~100, 기본 0). PATCH는 변경 필드만, parentId=null은 루트 이동. 응답에 id,isLeaf 추가. 형제 순서는 sortNo,id |
| POST P/dependencies, DELETE P/dependencies/{id} | {predecessorId,successorId}, 반환 id와 양 끝, type=FS |
| GET/POST P/deliverables, PATCH P/deliverables/{d}, GET/POST P/deliverables/{d}/revisions | 슬롯 {gateId,title,ownerId,required}, PATCH는 title,ownerId,required. 목록에 id,currentRevision,activeRequestId. 개정 {note,fileName,sizeBytes,sha256} → id,revNo,status,createdBy,createdAt 및 입력 필드 |
| POST P/deliverables/{d}/revisions/{r}/submit, GET /approvals?box=mine 또는 sent, GET /approvals/{a} | submit은 게이트와 같은 본문. mine은 현재 담당 대기, sent는 본인 상신 전체. 요청 id,projectId,projectVersion,subjectRef,subjectTitle,requesterId,status,currentSeq,steps[{seq,approverId,status,comment,decidedAt}] |
| POST /approvals/{a}/approve, /reject, /withdraw (동일 접두 경로) | {comment} 반려만 공백 불가. 결과는 최신 요청과 단계. GET 상세는 프로젝트 접근권한과 요청 참여 여부 또는 PM/ADMIN 확인 |
| GET/POST P/tickets, PATCH P/tickets/{id} | 목록 필터 kind,status,gateId,blocking. 등록 kind,title,description,ownerId,gateId?,severity(LOW/MEDIUM/HIGH),blocking,dueDate,probability?,impact?. 초기 OPEN. PATCH는 kind 외 변경 필드와 status. 반환에 id,status,score 추가. MEMBER 등록은 자신 담당, blocking=false |
| GET/POST /admin/users, PUT /admin/users/{u}/role, PUT /admin/users/{u}/active | ADMIN 전용. 생성 login,displayName,systemRole. PUT은 {systemRole}, {active}와 If-Match(그 사용자의 version). 응답 id,login,displayName,systemRole,active,version |
| GET /admin/users/{u}/work, GET /admin/audit | ADMIN 전용. 남은 일은 userId,groups[{kind,module,entityType,total,samples(최대 5)}]. 변경 기록은 최신순 200건이며 항목은 P/audit과 같다 |
| GET P/audit, GET P/links | 감사 최신순 id,actorId,action,subjectRef,beforeState,afterState,occurredAt,traceId. 링크는 접근 가능한 source,target,relation 목록. PDM 미등록 시 빈 목록 허용 |

**오류** — {code,message,traceId,violations:[{code,field?,entityId?,message}]}로 통일한다. 400 INVALID_INPUT은 필수값·범위·날짜·If-Match 누락/형식 오류, 401 UNAUTHENTICATED는 미인증·비활성, 403 FORBIDDEN은 역할·소유자·결재 순번 위반, 404 NOT_FOUND는 미존재·타 프로젝트 하위 ID, 405 METHOD_NOT_ALLOWED는 Allow 포함. 409는 STALE_VERSION, DUPLICATE, INVALID_TRANSITION, WBS_CYCLE, FS_CONFLICT, GATE_BLOCKED 등 현재 상태 충돌이다. 500 INTERNAL_ERROR는 traceId와 서버 예외 로그를 연결하며 SQL·스택을 응답에 노출하지 않는다. 인증 후 프로젝트 접근 → 하위 소속 → 행위 권한 → 버전 → 전이·불변식 순으로 확인한다.

`ObjectOptimisticLockingFailureException`은 flush·커밋 시점에도 409 STALE_VERSION으로 매핑한다. `PessimisticLockException`, `CannotAcquireLockException`, 락 대기 시간 초과와 데드락은 트랜잭션을 롤백하고 409 LOCK_CONFLICT로 반환한다. 래핑된 원인도 확인하며 일반 DB 장애는 500으로 구분한다.

**데모 픽스처** — admin, pm, engineer, qa, director, viewer, outsider 계정을 만든다. NPD-001 ‘전동 구동 모듈’에 pm 소유자, engineer 담당자, qa·director 결재자, viewer 조회자, outsider 비멤버를 배치한다. PLAN에 필수 ‘요구사항서’ DRAFT v1, 미해결 차단 이슈와 4×3 리스크, WBS에 가중치 1과 3인 100%·0% 리프와 유효한 FS를 넣어 25%를 보인다. NPD-002 ‘센서 하우징’은 qa 결재 대기 1건을 둔다. 초기화는 login·code로 최초 한 번, 재기동해도 사용자가 수정한 상태를 덮지 않는다.

## 4. PLM 쉘과 사용자 여정

왼쪽에 PLM 홈, PMS 프로젝트·결재함·이슈/리스크와 준비 중인 PDM(품목·BOM·문서·ECO)을 배치한다. 상단은 프로젝트 선택·현재 단계·데모 사용자다. PMS 영역에서 PDM 연결 카드는 미등록 시 확장 예정으로 표시하고 동작하지 않는 버튼은 두지 않는다.

- /dashboard는 내 결재·지연 작업·블로커에서 필터된 목록으로 이동한다. /projects는 검색·생성, /projects/:id는 개요·멤버·일정·최근 감사를 제공한다.
- 상세 하위 gates, wbs, deliverables, tickets 탭을 URL에 보존한다. 게이트 보드는 단계와 승인 근거·잠금 사유를 표시하고 각 위반에서 해당 산출물이나 티켓으로 이동한다. WBS 트리에서 접기·추가·이동·선후행 편집을 제공하고 FS 검증과 가중 롤업을 유지한다. 간트는 같은 행에 막대·진척·FS를 표시하는 읽기 전용 타임라인이다. 긴 기간은 간트 안에서만 가로 스크롤한다.
- 1차 및 2라운드 제외 범위는 FS 변경에 따른 자동 일정 재조정, 담당자 부하 지표, 부재 위임, Gate Hold·Recycle·조건부 통과다.
- 산출물은 최신 상태와 개정 이력·메타·결재선, /approvals는 내 결재/상신 및 승인·반려·회수를 제공한다. /tickets는 접근 가능한 프로젝트별 티켓을 선택해 같은 편집기를 사용한다. 권한 없는 액션은 숨기거나 이유와 함께 비활성화한다. 로딩·빈 화면·오류·충돌 복구와 키보드 포커스, 색 외 상태 텍스트를 포함한다.

## 5. PM용 네 워커 배정표

공통으로 opencode2 / opencode-go/deepseek-v4.1-flash를 사용한다. PM이 지정 루트에 로컬 저장소와 공통 기준 커밋을 준비한다. 각 워커는 아래 경로만 변경하며 다른 담당자의 파일을 직접 고치지 않는다. 빌드 산출물과 DB는 Git에서 제외한다. 아래 B는 pms/src/{main,test}/kotlin/studio/plm/pms, I는 plm-app/src/test/kotlin/studio/plm/it, M은 pms/src/main/resources/db/migration/pms다. 명령은 Windows PowerShell에서 루트 기준이다.

| 워커 | 독점 파일 경계 | 완료 조건과 명령 |
|---|---|---|
| W1 공통·조립 | 루트 Gradle·gradle/libs.versions.toml·wrapper·.gitignore·README.md·docs/**, plm-core/**(db/migration/core/V202612220100__core_init.sql 포함), pms/build.gradle.kts, B/api/**, pms/src/test/resources/**(application-test.yml 포함), pms/src/test/kotlin/studio/plm/pms/PmsTestApplication.kt(@SpringBootConfiguration), pms/src/testFixtures/**, plm-app/** 중 I/project/**와 I/quality/** 제외 | 공통 결재함·SPI·기본 Baseline 참여자·포트·fake, 오류·데모·Clock, JPA 설정·ArchUnit·H1 프로브·JDBC 프록시·testMysql·XML 게이트. 루트에서 `.\gradlew.bat :plm-core:test :pms:testFixturesClasses` 후 `.\gradlew.bat :plm-app:test --tests "studio.plm.it.core.*" --tests "studio.plm.it.arch.*"` |
| W2 프로젝트·일정 | B/{project,gate,wbs}/**, M/V202612220200__pms_project_gate.sql, M/V202612220201__pms_wbs.sql, I/project/** | 프로젝트 접근·대시보드·멤버·감사 조회, PMS ApprovalDecisionHandler, 게이트 상신, GateApprovalHandler와 Baseline 연결, WBS·FS, 프로젝트 시드. `.\gradlew.bat :pms:test --tests "studio.plm.pms.project.*" --tests "studio.plm.pms.gate.*" --tests "studio.plm.pms.wbs.*"` 및 `.\gradlew.bat :plm-app:test --tests "studio.plm.it.project.*"` |
| W3 산출물·품질 | B/{delivery,tracker}/**, M/V202612220202__pms_delivery_tracker.sql, I/quality/** | 산출물·티켓 API, PMS RevisionScheme과 DeliverableApprovalHandler, 게이트 근거 조회 구현, 품질 시드. `.\gradlew.bat :pms:test --tests "studio.plm.pms.delivery.*" --tests "studio.plm.pms.tracker.*"` 및 `.\gradlew.bat :plm-app:test --tests "studio.plm.it.quality.*"` |
| W4 UI·E2E | frontend/** 전체(패키지 잠금·API 타입·Vite 프록시·Vitest·Playwright·캡처 설정 포함) | 실 API 기반 전 화면과 시나리오. frontend에서 `npm.cmd ci`, `npm.cmd run test:run`, `npm.cmd run build`, 백엔드 준비 후 `npm.cmd run e2e`. 최초 잠금 파일은 W4가 생성한다. build에 타입 검사 포함 |

**Wave 1 — 먼저 계약을 고정한다.**

1. W1이 빌드 골격, core 공개 DTO, RevisionScheme·ApprovalDecisionHandler·ApprovalTargetHandler·ObjectRefResolver·GateVerificationHook·GatePassParticipant·Baseline 저장 계약, 엔진 submit/decide/withdraw와 아래 B/api 포트를 먼저 커밋한다. `:pms`에 `java-test-fixtures`를 적용하고 포트 fake는 W1 소유 `pms/src/testFixtures/**`에만 둔다.
   - `:plm-app`의 `testImplementation(testFixtures(project(":pms")))`로 가져온 fake는 `it.core` 전용 테스트 구성에서만 명시적으로 등록한다. core 마이그레이션·엔티티와 공통 앱 구성을 지정하고 PMS 실제 구현 스캔을 제외한다. W1 단독 커밋에서 컨텍스트 기동과 위 명령의 통과를 확인한다.
   - `it.arch`는 일반 JUnit이다. `it.project`, `it.quality`, `it.mysql`, 전체 앱·E2E에는 실제 빈과 전체 마이그레이션을 사용한다. W1의 통합 전용 MySQL 테스트는 `I/mysql`에 두고 Wave 1에도 컴파일되도록 HTTP·SQL과 공통 계약만 참조한다.
   - W1이 H1 장벽용 테스트 전용 no-op 프로브 빈과 순수 JDK JDBC 프록시를 제공한다. scope 선조회 직후와 쓰기 TX 시작 전 사이에 테스트에서만 프로브를 장벽으로 교체한다. 운영에서는 프로브 없이 실행한다. 프록시는 연결·실행 구간별 SQL 순서와 건수를 기록한다.
2. W1이 `docs/openapi.yaml`에 §3의 엔드포인트 표, 요청·응답 DTO, 헤더·상태, 오류코드 enum 및 위반 코드 목록과 JSON 예제를 동결한다. 결재자 자격과 기간 위반 코드도 포함한다. 게이트 사유는 필수 슬롯 누락·미승인·산출물 결재 대기·차단 티켓·근거 변경·훅 위반을 구분한다. W1만 계약을 변경하고 W2~W4는 동일 커밋을 기준으로 백엔드와 TS 타입을 맞춘다.
3. PM이 W1 단독 검증을 확인한 커밋을 Wave 2 공통 기준선으로 지정한다. W1은 V202612220200에서 참조할 테이블·키 이름을 계약에 명시한다. 해당 SQL 작성은 W2가 맡는다.

| B/api 계약 소유자 W1 | 구현과 소비 |
|---|---|
| ProjectAccess.requireRead(id,actor), lockForWrite(id,actor,expectedVersion), finishWrite(id), requireMember(id,userId) | W2 구현, W3 호출. lockForWrite가 첫 업무 SQL을 소유한다. locked scope에 ownerId, role, status, currentGateId 포함. finishWrite는 §2에 따라 flush 후 루트 @Version 반환 |
| GateAccess.requireGate(projectId,gateId) | W2 구현, W3가 산출물·티켓의 게이트 소속과 상태 확인에 사용한다. 결재 대상 전이는 core의 ApprovalTargetHandler 등록으로 처리한다 |
| QualityRead.evidence(projectId,gateId), blockers(projectId,gateId), blockingCount(projectIds), hasAssignments(projectId,userId) | W3 구현. W2가 게이트·대시보드·멤버 검증에 사용. evidence는 필수 슬롯마다 id,revisionId?,status를 제공한다. 이 읽기 구현은 저장소에만 의존해 순환 주입을 막는다 |
| DemoContributor.seed() | W1의 조건부 초기화 서비스가 단일 트랜잭션에서 사용자 @Order(10) → W2 프로젝트·게이트·WBS @Order(20) → W3 산출물·티켓·결재 @Order(30) 순으로 호출한다. 각 기여자는 같은 트랜잭션에 참여하며 중간 실패 시 앞선 기여자까지 전체 롤백한다. 별도 커밋과 시드 전용 우회 API를 금지한다 |

**Wave 2 — 병렬 구현과 통합 검증.** PM이 W1 기준 커밋에서 W2·W3·W4에 각기 별도 Git worktree와 브랜치를 배정한다. W2·W3는 독점 SQL과 도메인·포트 구현을, W4는 계약 예제 기반 화면·테스트를 병렬로 작성한다. PM이 세 결과를 W1과 로컬 통합한 뒤 동일 통합 커밋에서 실제 빈으로 W2·W3 앱 테스트, W4 실 API E2E 및 §6을 검증한다. 같은 체크아웃에서 Gradle clean과 테스트를 병렬 실행하지 않는다. 수정은 각 파일 소유자가 맡는다.

## 6. 필수 검증과 인계

**v1.2 회귀 검증** — W1은 ArchUnit, 가변·불변 엔티티별 SELECT 0건·INSERT 1건, 고정 Clock에서 서울 자정 전후와 설정 ZoneId 변경에 따른 지연 판정, 시드 중간 실패 시 전체 롤백, 낙관·비관 락 예외의 409 매핑, 트랜잭션 없는 발행 거부, PINNED 검증과 핸들러 0개·중복·실패 롤백을 확인한다. W2는 자식 쓰기당 projectVersion 1 증가, 기간 축소 시 작업·미통과 게이트의 범위 위반 거절, 부모 progress 비저장, 이중 최종 승인 후 Baseline 한 건과 상신 근거 일치, 참여자 실패 시 스냅샷·커밋 후 알림 부재를 검증한다. W3는 중간 승인 시 릴리스 금지, RELEASED 변경 차단, 새 개정 후 이전 리비전·파일 메타 보존과 기존 PMS 응답 호환성을 검증한다.

1. **백엔드** — 루트에서 `.\gradlew.bat clean check :plm-app:bootJar --warning-mode all`. 기본 DB는 H2다. 빈 DB Flyway 적용·재시작과 JPA validate, 비활성 데모·시드·콘솔, 권한별 MockMvc 400/401/403/404/405/409/500과 traceId를 확인한다. JUnit 5로 다단계 반려·회수·자기결재, 승인 후 새 개정, 차단 이슈 추가 후 승인 거절, 훅 실패 시 상태·감사 롤백과 통과 이벤트 미발행, 멤버 해제·취소 권한까지 검증한다. W2·W3는 각각 게이트·산출물 submit에 부적격 결재자를 포함한 MockMvc 사례로 400 INVALID_INPUT, APPROVER_NOT_ELIGIBLE과 무변경을 확인한다.
2. **그래프·경합** — 1:3 가중 25%, 동일 가중 평균, 중첩 이동 전후 양쪽 조상, 부모·FS 간접 순환, 날짜 경계와 후행 시작 후 선행 하향을 검증한다. 서로 다른 스레드·커넥션·트랜잭션에서 장벽으로 동시 요청을 맞춘다. 같은 버전의 이중 최종 승인, 진척 0인 형제 A와 B를 서로의 자식으로 옮기기, 최종 승인 대 차단 티켓 등록은 한 건만 성공하고 나머지는 409여야 한다. 새 트랜잭션에서 최종 상태와 감사·이벤트 수를 확인한다.
3. **실DB 분리** — Windows 노트북에는 Docker·MySQL이 없다. 오너가 기동을 보류하는 동안 로컬 H2·Vitest·Playwright·Visual QA 결과와 별도로 다음 문구를 그대로 표기한다. **MySQL 게이트 미실행·미검증 — 머지/릴리스 전 오라클 MySQL 8.0 기동 후 실행 필수**
4. **프론트** — 지정 Node 24.24.0 경로를 PATH 앞에 두고 W4 명령을 실행한다. Vitest는 사용자 전환 뒤 이전 응답 폐기, 역할별 액션, 409 복구, 트리·간트 행 정렬, 위반 링크, 결재선 순서를 다룬다. Vite는 127.0.0.1:5173에서 /api를 127.0.0.1:8080으로 프록시한다.
5. **실행** — 로컬 데모는 PowerShell 세션에 `$env:PLM_DEMO='true'`와 `$env:PLM_SEED='true'`를 각각 설정한 뒤 `.\gradlew.bat :plm-app:bootRun --args='--spring.profiles.active=local'`을 실행한다. 다른 터미널의 frontend에서 `npm.cmd run dev`. E2E에는 동일 두 플래그와 test 프로파일의 별도 메모리 H2를 사용한다. 로컬 사용자 DB를 초기화하지 않는다. Playwright는 신규 서버와 격리된 계정·프로젝트를 사용하고 테스트별 고유 code를 부여한다.

**MySQL 필수 게이트 이전 및 실행**

- 오너의 기동 보류가 해제되면 PM은 로컬 검증을 마친 깨끗한 통합 커밋의 전체 SHA-1을 기록한다. 해당 커밋을 `git bundle`로 `oracle-orca` 전용 검증 디렉터리에 이전한다. 원격 push·PR 없이 번들을 검증하고 별도 체크아웃에서 `git rev-parse HEAD`의 전체 SHA-1을 로컬 값과 대조한다. 불일치나 미커밋 변경이 있으면 실행 결과를 인정하지 않는다.
- `oracle-orca`의 Docker `mysql:8.0.40` 전용 빈 스키마 `plm_test`만 사용한다. DB_URL/DB_USER/DB_PASSWORD는 환경에서 주입한다. 같은 커밋에서 `./gradlew :plm-app:testMysql`로 아래 필수 5건을 포함한 전체를 실행하고 커밋·DB 버전·JUnit XML을 함께 기록한다. 머지·릴리스 전 전부 통과해야 한다.
- W1이 Flyway MySQL 지원과 JDBC 드라이버를 포함한다. 기본 check는 `@Tag("mysql")`을 제외한다. testMysql은 실제 빈으로 실행하며 연결 부재·다른 DB·테스트 미발견은 실패다. 경합은 InnoDB REPEATABLE READ, 별도 커넥션과 제어 가능한 장벽을 사용한다. 새 트랜잭션에서 최종 상태를 확인한다.

| 담당·테스트 경로 | 고정 메서드명 | 합격 기준 |
|---|---|---|
| W1 I/mysql | mysqlFlywayMigrateAndValidate | 빈 DB에 전체 마이그레이션, Flyway validate와 Hibernate validate, 재기동 성공 |
| W2 I/project | mysqlGatePassRace | 동일 게이트 최종 승인 2건 중 1건만 통과, 다른 1건 409, Baseline과 통과 이벤트 각각 1건. 아래 독립 락 대기 만료 사례도 필수 |
| W2 I/project | mysqlInboxFinalApprovalVsBlockingTicket | 아래의 선조회와 잠금 사이 경합을 실제 공통 결재함 경로로 재현 |
| W1 I/mysql | mysqlProjectCodeAndLoginUniqueRace | project.code와 user.login 각각 별도 동시 생성 시 정규화된 한 행만 커밋, 다른 요청은 중복 충돌 |
| W1 I/mysql | mysqlLoginCaseNormalization | 대소문자만 다른 login이 동일 사용자로 조회되고 중복 생성되지 않음. 저장값은 소문자 |

**락 대기 만료 1건** — `mysqlGatePassRace` 안에서 일반 동시 승인과 데이터를 분리한다. A가 별도 프로젝트 행을 잠근 채 유지하고 B가 다른 물리 연결에서 해당 프로젝트의 유효한 쓰기를 요청한다. B의 실제 세션 대기 한도 5초와 응답 409 LOCK_CONFLICT를 검증한다. 클라이언트 타임아웃·STALE_VERSION은 실패다. A를 해제하고 B의 상태·버전·감사 변경이 없음을 검증한다. 이 사례와 일반 경합이 모두 통과해야 해당 메서드가 성공한다.

**결재함 경합의 판정** — 승인 요청 A가 쓰기 밖에서 scope를 읽은 직후 멈춘다. B가 프로젝트 잠금을 잡고 해당 게이트에 blocking 티켓을 등록·커밋한다. A를 재개해 첫 쓰기 트랜잭션 SQL이 프로젝트 FOR UPDATE인지 기록한다. 기존 If-Match로는 409 STALE_VERSION이어야 한다. 별도 초기 상태에서 같은 순서를 반복하되 A에 B 커밋 후 예상 버전(v+1)을 미리 넣어 버전 검사를 통과시킨다. 이때 409 GATE_BLOCKED와 B의 티켓 ID가 필수다. 두 경우 모두 결재 PENDING, 게이트 IN_REVIEW, Baseline·통과 이벤트 0건이어야 한다. 단순히 임의의 409만 확인하면 실패다.

**JUnit XML 게이트** — W1이 전체 실행 기준의 태스크별 최소 실행 수와 허용 스킵 목록을 `docs/test-baseline.json`에 고정한다. 기본 허용 목록은 비어 있다. 최초 기준은 계획한 필수 사례를 포함하고 이후 임의 하향하지 않는다. 각 모듈의 신규 `build/test-results/<task>/TEST-*.xml`만 읽고 실행 수(tests − skipped) ≥ 기준선, 실패·오류·허용 외 스킵 각 0건을 강제한다. testMysql은 기준선의 최소 수(`docs/test-baseline.json`)에 더해 위 다섯 이름이 각각 실제 성공해야 한다. XML 부재·이전 실행 재사용·필수 이름 누락·중복 집계는 실패다. 워커별 필터 실행과 전체 검증 결과를 구분한다.

**Playwright 필수 경로** — 실제 API로 아래 결과를 단언한다. 정적 목 데이터로 통과 처리하지 않는다.

- PM 로그인 선택 → 프로젝트 생성·멤버 지정 → 대시보드와 상세 일치 → viewer 편집 제한·outsider 접근 거부.
- 트리 추가·가중치 조정·이동 → 간트와 롤업 일치 → 순환·FS 위반 거부 → 새로고침 후 보존.
- engineer 개정 상신 → qa 사유 반려 → v2 생성 → qa·director 순차 승인 → v1 반려 이력 유지.
- Playwright에서 유효한 결재자를 선택한 후 제출 직전 PM이 해당 멤버를 VIEWER로 변경한다. 최신 projectVersion과 기존 결재자 ID를 사용해 브라우저에서 실제 submit을 보내고 400 INVALID_INPUT·APPROVER_NOT_ELIGIBLE 및 새 결재 미생성을 확인한다. UI가 이미 부적격자를 걸러내면 Playwright의 요청 컨텍스트로 검증한다.
- 미승인 필수 산출물과 차단 티켓의 각 사유 확인 → 티켓 해결 → PM 게이트 상신 → 새 블로커 등록 후 최종 승인 거부 → 해소 후 재승인 → 다음 단계 개방과 감사 확인.
- RISK 점수·필터, 대기 결재 회수, 두 브라우저 컨텍스트의 stale 저장 409와 재조회, 소유자 취소 후 읽기 전용 전환.

**Visual QA와 보고** — W4는 frontend/test-results/visual/에 1440×900 기준 01-dashboard, 02-project, 03-gate-blocked, 04-wbs-gantt, 05-revisions, 06-inbox, 07-risk, 08-gate-passed PNG와 390×844 기준 09-mobile-shell, 10-mobile-wbs PNG를 남긴다. 폰트·데이터 로드 후 촬영하고 페이지 오류·콘솔 오류·예상 외 네트워크 실패를 수집한다. PLAN-PR은 원본을 직접 열어 한글 잘림, 표·막대 행 일치, 버튼 가림, 대비·상태 구분, 오버플로와 모바일 메뉴를 확인한다.

PM은 검증한 커밋·기준 diff, 스위트별 실행 수/실패/스킵, DB 종류, 스크린샷 경로와 미해결 사항을 인계한다. 같은 커밋을 검토 봇과 Claude Code Opus가 독립 검수한다. 수정 후 관련 게이트를 재실행하고 PLAN-PR이 최종 설계 대조·Visual QA·PR 초안·실행법을 정리한다. 이 문서의 명령과 화면은 검증 계획이며 실행 결과가 아니다.

Opus 등 Claude 계열이 승격 수정에 참여한 마일스톤은 리뷰어 중 최소 1명 이상을 Codex/Gemini 계열로 배치한다.

---

## 부록 A. 1차 AI/문서 RAG 확장용 초경량 예약 슬롯 (오너 확정, 2026-12-22)

1차에는 벡터 DB·임베딩·LLM 호출·Outbox 워커를 구현하지 않되, 추후 :plm-ai 또는 외부 RAG 파이프라인을 기존 PMS/PDM 수정 없이 연결하기 위해 아래 2개 초경량 슬롯만 plm-core에 미리 포함한다.

1. **core_file_meta 확장 컬럼 2개 (nullable)**:
   - mime_type VARCHAR(128) NULL
   - storage_key VARCHAR(512) NULL
   - 1차 API에서는 선택 입력(null 허용), 기존 메타(ileName, sizeBytes, sha256) 계약을 유지한다.
2. **RevisionStateChangedEvent (AFTER_COMMIT) 도메인 이벤트 1종**:
   - core_revision의 lifecycle_state가 RELEASED 또는 OBSOLETE로 전이될 때 동일 트랜잭션에서 RevisionStateChangedEvent(eventId, ownerRef, scopeRef, revisionId, revisionLabel, iteration, lifecycleState, sha256, actorId, occurredAt)를 발행한다(TransactionSynchronizationManager.isActualTransactionActive() 가드 적용).
   - 1차는 프로세스 내부 알림용이며, 후속 구독자는 @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)로 구독한다.
