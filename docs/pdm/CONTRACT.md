# PDM 2차 공통 계약

Wave 1이 정하고 A·B·C·D가 같은 동결 커밋에서 구현한다. 이 문서와 아래 파일이 어긋나면 파일이 우선한다. 통합 게이트는 H2로 돌고, 실제 MySQL 8.0 계약 테스트는 CI의 `mysql-8.0`에서 따로 돈다(9절).

| 계약 | 기준 파일 | 자동 확인 |
|---|---|---|
| HTTP 경로·DTO·오류 | [openapi.yaml](openapi.yaml) | `PdmOpenApiContractTest` |
| 포트와 DTO | `pdm/src/main/kotlin/studio/plm/pdm/api/` | `PdmContractTest`, `PdmArchitectureRulesTest` |
| EBOM 테이블과 MBOM 확장 | [bom-schema-contract.sql](bom-schema-contract.sql), [bom-mbom-extension.sql](bom-mbom-extension.sql) | `PdmBomSchemaContractTest` |
| 화면 훅과 BOM 컴포넌트 | [ui-contract.md](ui-contract.md) | `frontend/tests/hooks/` |
| 고정한 SQL의 기준 커밋 | [migration-baselines.json](migration-baselines.json) | `tools/gates/migration_gate.py` |
| 결과 하한·고정 테스트·필수 사례 | [results-baseline.json](results-baseline.json), [frozen-tests.json](frozen-tests.json), [required-cases.json](required-cases.json) | `tools/gates/verify_results.py` |

SQL 동결 커밋은 `migration-baselines.json`에 순서대로 있다. A·B·C·D는 Wave 1 동결(`3914186`)을 등록한 커밋에서 나눴고, 이어서 통합본 `490547f`(16개), PDF 첨부 `f488b06`(17개), ECR 분리 `8f974ba`(19개), `V202612230018`~`0020`을 담은 `f8c5104`(22개), `V202612230021`~`0022`를 담은 `9a5c752`(24개), `V202612230023`을 담은 `3f3193e`(25개)를 등록했다. 이후 1단계 로그인 인증 `V202612230024`를 담은 `01a6157`(26개)과 2단계 공통 코드·시스템 설정 `V202612230025`~`0026`을 담은 `c3268d4`(28개), v1.2.0부터 쓰인 `V202612230027`~`0029`를 담은 v1.3.0 병합 커밋 `9c05338`(31개)을 등록했다. 계약을 바꿔야 하면 각자 고치지 말고 조정자에게 요청한다.

## 1. 파일 경계

| 담당 | 고칠 수 있는 곳 |
|---|---|
| Wave 1 | 루트 Gradle, `plm-core`, `plm-app` 조립·설정, `pdm`의 빌드 파일·`api`·`shared`·`testFixtures`·`PdmTestConfiguration`, `it/pdm`의 공통 파일, `docs/pdm`, `tools/gates`, `frontend/src/hooks`, `frontend/tests/hooks`, `frontend/src/features/pdm/contract`, `frontend/vite.config.ts` |
| A | `studio.plm.pdm.part`, `studio.plm.pdm.bom`의 main·test, `plm-app` 테스트 `it/pdm/part`, `it/pdm/bom`, SQL `V202612230001`~`0009` |
| B | `studio.plm.pdm.vault`, `studio.plm.pdm.change`의 main·test, `plm-app` 테스트 `it/pdm/vault`, `it/pdm/change`, SQL `V202612230010`~`0019` |
| C | `frontend`의 내비게이션, `src/api`, 나머지 PDM 화면과 BOM 컨테이너, `tests/pdm`, `e2e` |
| D | `frontend/src/features/pdm/bom-view/` 전부(컴포넌트·스타일·테스트) |

- 의존 방향은 `plm-app → pdm → plm-core`다. PMS와 PDM은 서로 import·조인·FK를 하지 않는다.
- 기능 패키지끼리는 직접 import하지 않고 `api` 포트로만 부른다. `part`와 `bom`은 같은 담당이라도 서로 순환하지 않는다.
- 운영 코드에 대역(fake)을 두지 않는다. 대역은 `pdm/src/testFixtures`에만 있다.
- 기존 테스트를 지우거나 완화하거나 건너뛰지 않는다.

## 2. HTTP 규칙

경로는 `/api/v1/pdm/scopes/{scopeId}/…`다. 전체 63개 작업은 openapi.yaml에 있다.

| 종류 | 응답 |
|---|---|
| 범위 안의 목록 | `{scopeVersion, items}` |
| 품목·문서·BOM·ECO 목록에 `page`를 보낸 경우 | `{scopeVersion, items, page, size, totalItems, totalPages}` ([설명](large-lists-and-conflicts.md)) |
| ECO 목록에 `page` 없이 `after`를 보낸 경우 | `{scopeVersion, items, hasNext}` ([설명](large-lists-and-conflicts.md)) |
| 범위 안의 단건 | `{scopeVersion, item}` |
| 쓰기 | `{scopeId, scopeVersion, result}` |

- 기존 범위의 모든 쓰기는 `If-Match: "<scopeVersion>"`이 필수이고 성공할 때마다 정확히 1 오른다. `POST /pdm/scopes`만 예외다. `POST …/boms/{bomId}/cad-comparison`은 읽기지만 `If-Match`가 똑같이 필수이며, 버전을 올리지 않고 단건 읽기처럼 응답한다.
- PUT은 편집 필드 전체를 교체한다. 소유자·상태·버전은 요청으로 받지 않는다.
- 수량은 10진 문자열이다. 변환은 `PdmQuantity`, 번호 정규화는 `PdmNumbers`만 쓴다.
- 고정 개정이 없으면 404다. 최신본으로 대체하지 않는다.

**확인 순서**

1. 401 인증
2. 400 입력 형식과 If-Match
3. 404 범위 없음
4. 403 활성 멤버 아님
5. 404 하위 객체 없음, 다른 범위·다른 부모 소속
6. 403 행위 권한 없음
7. 409 `STALE_VERSION`
8. 400·409 전이와 불변식

**2차에 추가한 오류 코드**

| 코드 | 상태 | 쓰임 |
|---|---|---|
| `BOM_CYCLE` | 409 | 직접·간접 순환. 위반 코드 `COMPONENT_CYCLE` |
| `CHECKOUT_CONFLICT` | 409 | 다른 사람이 체크아웃한 문서 |
| `RELEASE_BLOCKED` | 409 | 상신·최종 승인 때 릴리스 조건 위반 |
| `STORED_FILE_UNAVAILABLE` | 409 | 좁은 쓰기 확인을 켠 공유 저장소에서 이 문서의 저장 파일이 없거나 기록과 다름 |

위반 코드: `MEMBER_HAS_DRAFTS`, `MEMBER_HAS_CHECKOUTS`, `COMPONENT_CYCLE`, `COMPONENT_MISMATCH`, `COMPONENT_NOT_RELEASED`, `REVISION_NOT_LATEST`, `REVISION_NOT_EDITABLE`, `FILE_TOO_LARGE`, `DOCUMENT_FILE_REQUIRED`. 나머지는 1차 코드를 그대로 쓴다.

**공통 결재함**: PDM 결재도 `/approvals`를 쓴다. 1차 호환을 위해 응답 필드 이름은 `projectId`, `projectVersion` 그대로이고 PDM에서는 scopeId, scopeVersion을 뜻한다. 화면은 `subjectRef.module`로 구분한다.

## 3. 권한과 상태

| 역할 | 읽기 | 생성·자기 초안 편집·체크아웃 | 결재자 지정 | 멤버 관리 |
|---|---|---|---|---|
| MANAGER | O | O | X | O |
| EDITOR | O | O | X | X |
| APPROVER | O | X | O | X |
| VIEWER | O | X | X | X |

- 초안은 소유자만 고친다. MANAGER와 ADMIN도 예외가 아니다(`requireDraftOwner`). 문서 체크아웃은 편집 역할이면 누구나 할 수 있다.
- 소유자는 `PUT …/owners/{entityType}/{entityId}`로 바꾼다(`requireOwnerChange`). MANAGER는 언제나 바꾸고, 편집 역할인 현재 소유자는 범위의 소유자 변경 규칙이 `MANAGER_AND_OWNER`일 때만 바꾼다. 대상은 범위·품목·BOM·문서·ECO·ECR이다. 새 소유자는 활성 MANAGER·EDITOR여야 하고 범위는 MANAGER여야 한다. ECO·ECR은 DRAFT일 때만 바꾼다. 문서 체크아웃과 결재 상신자는 바뀌지 않는다. 감사 `PDM_OWNER_CHANGED`에 이전 소유자와 새 소유자를 남긴다. 유형별 구현은 `PdmOwnedTarget`이다.
- 소유자 변경 규칙은 범위마다 하나다. `MANAGER_AND_OWNER`(기본값, MANAGER와 편집 역할인 현재 소유자) 또는 `MANAGER_ONLY`다. 범위 소유자는 항상 MANAGER이므로 범위 자체의 소유자 변경은 두 규칙이 같다. 규칙은 그 범위의 MANAGER만 `PUT …/owner-change-rule`로 바꾸고, 멤버가 아닌 ADMIN은 범위 조회의 `ownerChangeRule`을 읽기만 한다. 서버는 잠근 범위 행의 값으로 판정하므로 규칙을 `MANAGER_ONLY`로 바꾼 뒤 낡은 화면에서 온 편집자 소유자의 요청은 409보다 먼저 403이다. 값이 바뀔 때만 감사 `PDM_OWNER_CHANGE_RULE_CHANGED`에 이전·새 값을 남긴다. PMS 프로젝트에는 이 규칙이 없다(소유자는 항상 PM이다).
- ADMIN은 멤버가 아니어도 읽는다. 쓰기는 ADMIN도 멤버 역할을 따른다.
- 결재는 지정된 APPROVER만, 회수는 편집 역할(MANAGER·EDITOR)을 유지한 상신자만 한다. 상신 뒤 강등된 상신자의 회수는 버전과 관계없이 403이다. 자기결재는 할 수 없다.
- 진행 중인 업무가 남은 멤버는 해제하거나 편집 권한 없는 역할로 바꿀 수 없다(`PdmMembershipGuard`). 409 `REFERENCE_IN_USE`이며 위반 코드는 아래와 같다. EDITOR와 MANAGER 사이의 변경은 막지 않는다.

| 남은 업무 | 막는 조건 | 위반 코드 |
|---|---|---|
| 소유한 ECO | DRAFT 또는 IN_REVIEW | `MEMBER_HAS_DRAFTS` |
| 소유한 ECR | IN_REVIEW(결재 중). 버려진 DRAFT와 APPROVED는 막지 않음 | `MEMBER_HAS_DRAFTS` |
| 소유한 문서 | 문서별 **최신** 개정이 IN_WORK 또는 IN_REVIEW | `MEMBER_HAS_DRAFTS` |
| 소유한 품목·BOM | 객체별 **최신** 개정이 IN_WORK | `MEMBER_HAS_DRAFTS` |
| 본인이 체크아웃한 문서 | 체크아웃이 남아 있음(문서 소유자와 무관) | `MEMBER_HAS_CHECKOUTS` |

최신 개정이 발행됐으면 IN_WORK로 남은 과거 반복은 멤버 변경을 막지 않는다.

**체크아웃과 발행**

- 활성 체크아웃이 있는 문서는 누가 체크아웃했든 ECO로 상신하거나 최종 승인할 수 없다. 409 `RELEASE_BLOCKED`이고 위반은 `MEMBER_HAS_CHECKOUTS`, `field=items`, `entityId=문서 ID`다. ECO·결재·대상·감사·버전은 하나도 바뀌지 않는다.
- 중간 승인, 반려, 회수는 체크아웃을 검사하지 않는다.
- 체크아웃은 편집 역할인 본인만 취소하거나 체크인한다. MANAGER·ADMIN·문서 소유자의 강제 취소는 없다. 아래 선택 정책으로 켠 범위의 체크아웃 복구만 예외다.
- **제약:** 체크아웃한 사람이 부재하면 그 문서를 담은 ECO의 상신과 최종 발행은 본인이 체크아웃을 정리할 때까지 보류된다. 상신 전이면 그 문서를 ECO 대상에서 빼고 진행할 수 있다.
- 문서 대상의 `fileAttached`는 고정한 개정에 체크인한 파일이 있는지다. 품목·BOM과 이 값을 기록하기 전의 상신 근거는 null이며 "없음"으로 표시하지 않는다.

**선택 정책 (기본 꺼짐)**

서버 설정의 범위 코드 목록으로만 켜고 재시작해야 바뀐다. `*`는 모든 범위다. `PdmScopeView.policies`가 범위마다 켜진 값을 알린다.

| 설정 | 켜면 | 할 수 있는 사람 |
|---|---|---|
| `plm.pdm.policy.required-file-scopes` | 체크인한 파일이 없는 문서 개정을 상신과 최종 승인에서 똑같이 막는다. 409 `RELEASE_BLOCKED`, 위반 `DOCUMENT_FILE_REQUIRED`, `field=items`, `entityId=문서 ID` | 해당 없음 |
| `plm.pdm.policy.checkout-recovery-scopes` | `POST …/documents/{documentId}/recover-checkout`. 다른 사람의 체크아웃 한 건만 푼다 | 범위 MANAGER |
| `plm.pdm.policy.eco-cancel-scopes` | `POST …/ecos/{ecoId}/cancel`. 쓰지 않은 ECO 초안을 `CANCELLED`로 닫는다. [선택 마이그레이션](optional/eco-cancel/README.md)이 먼저 필요하다 | 편집 역할인 초안 소유자 |

- 문서에는 유형 구분이 없으므로 파일 필수는 범위 단위다. 켜기 전에 상신된 ECO도 최종 승인에서 막힌다. 반려하거나 회수한 뒤 체크인하고 다시 상신한다. 이미 발행된 기록은 다시 검사하지 않는다.
- 체크아웃 복구는 사유(500자 이하)와 문서 번호 확인을 받고, 보유자·기준 개정·체크아웃 시각이 요청과 모두 같을 때만 체크아웃 행을 지운다. 다르면 409 `STALE_VERSION`이다. 개정·파일·소유자는 바꾸지 않는다. 감사는 `PDM_DOCUMENT_CHECKOUT_RECOVERED`다.
- ECO 취소는 한 번도 상신하지 않았고 대상이 없으며 다른 업무가 연결하지 않은 DRAFT만 받는다. 부재자의 초안은 MANAGER가 소유자를 넘겨받은 뒤 취소한다. ECO·번호·ECR 승인은 그대로 두고 ECR의 현재 연결만 비우며, 이전 연결은 `pdm_eco_cancellation`과 감사(`PDM_ECO_CANCELLED`, `PDM_ECR_ECO_UNLINKED`)에 남는다. 잠금 순서는 `pdm_scope → pdm_eco → pdm_ecr`이다.

**개정**

- 개정 ID는 모두 `core_revision.id`다. 번호·상태·작성자는 `core_revision`에만 두고 `RevisionService`로만 바꾼다.
- 번호는 A.1에서 시작한다. `NEW_ITERATION`(A.2)은 최신이 IN_WORK일 때, `NEW_REVISION`(B.1)은 최신이 RELEASED일 때만 만든다.
- 최신 개정만 편집하고 릴리스한다. 지나간 미발행 반복은 IN_WORK로 남지만 고칠 수 없다.
- 릴리스는 ECO로만 한다. PDM은 REJECTED를 쓰지 않는다. 반려·회수되면 대상은 IN_WORK, ECO는 DRAFT로 돌아간다.

## 4. 쓰기 트랜잭션과 잠금 순서

모든 쓰기와 결재 결정이 같은 순서로 잠근다.

1. `pdm_scope` 한 행 FOR UPDATE. 트랜잭션의 첫 업무 SQL이다.
2. 대상 마스터와 그 개정. 유형마다 마스터를 ID 오름차순으로 잠근 뒤, 바뀔 `core_revision` 행을 ID 오름차순으로 잠근다. 유형 순서는 BOM → DOCUMENT → PART다. ECO 쓰기와 결재는 `pdm_eco` 행을 이보다 먼저 잠근다.
3. `core_approval_request`
4. `core_approval_step`
5. 종속 행(라인, 체크아웃, ECO 대상, ECN)

- 릴리스 대상은 `PdmReleaseCoordinator.lock`이 2번 전체를 처리한다. ECO는 변경 전후 개정을 모두 잠근다.
- 그 밖의 쓰기는 자기 마스터를 FOR UPDATE로 잠근 뒤 `RevisionService.lockAll(개정 ID들)`을 부른다. 새 개정을 만들 때는 마스터와 현재 최신 개정을 잠근다.
- PMS의 게이트 상신은 `pms_project` 다음에 지정한 대상의 `pdm_scope`를 ID 오름차순으로 모두 잠그고, 상신자의 `pdm_scope_member`와 2번을 이어서 잠근다(`PdmGateTargetSource.lock`). 값을 바꾸지 않으므로 `lockForWrite`를 쓰지 않고 범위 버전도 올리지 않는다. 범위를 잠근 뒤 PMS 프로젝트를 잠그거나, 범위 여럿을 다른 순서로 잠그는 경로를 만들지 않는다.
- PMS의 게이트 최종 승인도 `pms_project` 잠금 뒤 결재 엔진을 부르기 전에 `PdmGateTargetSource.lockSealed`가 상신 때 고정한 대상의 `pdm_scope`(ID 오름차순) → 2번(`PdmReleaseCoordinator.lock`과 최신 발행 개정 잠금 조회) 순으로 잠그고 최신 발행본인지 검증한다. 통과한 대상 목록은 트랜잭션에 등록되며, 이어서 결재 요청·단계를 잠근 뒤 게이트 통과 사슬에서 `PdmGatePassParticipant`가 잠근 목록과 기준선에 더할 대상이 일치할 때만 기준선에 추가한다(불일치 시 전체 롤백). 값을 바꾸지 않으므로 범위 버전은 오르지 않는다.
- 읽기만 하는 하위 참조의 개정은 잠그지 않는다. 상태 변경도 같은 범위 루트를 먼저 잠그므로 그사이 바뀌지 않는다.

```kotlin
@Service
class PartService(private val access: PdmAccess, private val parts: PartRepository, private val revisions: RevisionService) {
    @Transactional
    fun put(scopeId: String, partId: String, body: PartPut, actor: Actor, expected: Long): PdmWriteResponse<PartView> {
        lateinit var part: Part
        access.lockForWrite(scopeId, actor, expected) { scope ->
            part = parts.findByIdAndScopeId(partId, scopeId) ?: throw PlmException.notFound("품목을 찾을 수 없습니다.") // 404
            scope.requireDraftOwner(part.ownerId, actor)                                                              // 403
        }
        // 여기부터 버전이 확인된 상태다. 마스터 → 개정 순으로 잠근다.
        parts.lockById(partId)
        revisions.lockAll(listOf(latestRevisionId(part)))
        // 전이·불변식 검사 → 변경 → 감사 기록.
        return PdmWriteResponse(scopeId, access.finishWrite(scopeId), view(part))
    }
}
```

- `lockForWrite`보다 먼저 같은 트랜잭션에서 SELECT하지 않는다. 범위를 추론하려고 미리 읽었다면 잠근 뒤 다시 확인한다.
- `authorize` 안에서는 404와 403만 던진다. 400·409 업무 검사는 그 뒤에 한다.
- `finishWrite`는 마지막에 정확히 한 번 부른다. 빠뜨리면 커밋 직전에, 두 번 부르면 그 자리에서 `IllegalStateException`이 나고 상태·감사·통지·버전이 모두 롤백된다. 바뀐 값이 없는 성공도 예외가 아니다. 다만 역할이 그대로인 멤버 저장과 값이 그대로인 소유자 변경 규칙 저장은 감사를 남기지 않는다.
- 컨트롤러는 `actor: Actor`, `expected: ExpectedVersion` 파라미터를 받는다. 오류는 `PlmException`으로 던진다.
- 읽기는 항상 `requireRead`를 먼저 부른다. 역조회·diff·감사·다운로드도 같다.

## 5. 포트(SPI)

| 포트 | 구현 | 소비 |
|---|---|---|
| `PdmAccess` | Wave 1 `PdmAccessService` | A, B |
| `PdmReleaseTarget` | A: PART, BOM · B: DOCUMENT | `PdmReleaseCoordinator` |
| `PdmApprovalSubject` | B: ECO, ECR | `PdmApprovalDecisionHandler` |
| `PdmReferenceReader` | A: PART, BOM · B: DOCUMENT, ECO, ECN, ECR | `PdmObjectRefResolver` |
| `PdmMembershipGuard` | A: 품목·BOM 초안 · B: 문서·ECO 초안, 체크아웃, 결재 중인 ECR | `PdmScopeService` |
| `PdmDemoContributor` | Wave 1 `@Order(10)`, A `@Order(20)`, B `@Order(30)` | `DemoSeed` |
| `PdmPdfSource` | B: `DocumentPdfSource` | A: 품목 PDF·STEP 첨부 |
| core `GateTargetSource` | Wave 1 `PdmGateTargetSource` | PMS 게이트의 PDM 대상 지정·상신 |

- 유형별 포트는 `entityType` 하나에 빈 하나다. 중복 등록은 오류다. 미등록이면 릴리스 대상은 404, 참조는 없음으로 처리하고 결재 대상은 조립 오류다. 기능이 하나도 없어도 앱은 기동한다.
- core의 `ApprovalDecisionHandler`, `ApprovalTargetHandler`(PDM), `RevisionScheme`(PDM), `ObjectRefResolver`(PDM)를 따로 등록하지 않는다. 이미 공통 구현이 있거나 `PdmApprovalSubject`가 겸한다.

**ECO 흐름(B)**: B는 A의 서비스를 부르지 않고 코디네이터만 쓴다.

```kotlin
// 상신: ECO 행을 잠근 뒤
coordinator.lock(scopeId, items)
coordinator.requireValid(scopeId, items, LifecycleState.IN_WORK)
engine.submit(command)                                       // onSubmitted에서 freeze: 전체 IN_WORK → IN_REVIEW
// lockForDecision: ECO 행 → coordinator.lock(scopeId, items) 순으로 잠그고 활성 결재인지 확인한다
// onRejected · onWithdrawn: reopen + ECO DRAFT
// onApproved: 최종 승인 때만 불린다
coordinator.requireValid(scopeId, items, LifecycleState.IN_REVIEW)
coordinator.release(scopeId, items, actor)                   // 전체 RELEASED, ECN 1건 INSERT
```

ECO 행은 항상 `coordinator.lock`보다 먼저 잠근다. 수정·상신·결재 모두 `pdm_scope → pdm_eco → coordinator.lock` 순서다.

ECO 저장은 형식이 맞는 대상의 `entityId`·`fromRevisionId`·`toRevisionId`를 멤버 확인 뒤, 소유자·버전 확인 전에 `coordinator.describe`로 잠그지 않고 확인한다. 하나라도 없거나 다른 부모·다른 범위 소속이면 이유를 구분하지 않는 같은 404 `NOT_FOUND`이며 위반 목록은 비어 있다. 이때 범위 루트 외에는 잠그지 않고 아무것도 바꾸지 않는다. 형식 오류와 중복 대상은 400이다.

상신과 최종 승인에서 `fromRevisionId`는 그 대상의 **가장 최근에 발행된 개정**이어야 한다. 발행된 적이 있는데 비어 있으면 `REQUIRED`, 더 오래된 발행 개정이면 `REVISION_NOT_LATEST`, 미발행 개정이거나 다른 부모의 개정이면 `REFERENCE_NOT_FOUND`이며 모두 409 `RELEASE_BLOCKED`다. 한 번도 발행되지 않은 대상만 비워 둔다. 초안 저장은 이 조건으로 막지 않는다.

결재 권한은 `PdmApprovalDecisionHandler`가 버전보다 먼저 확인한다. 지정된 결재자라도 자기 차례가 아니면 버전과 관계없이 403이다. 이미 끝난 결재는 409다.

**릴리스 대상(A)**: `lockAll`은 마스터만 받은 ID 순서대로 잠그고 다른 범위면 404다. 개정은 코디네이터가 잠근다. `validate`는 데이터를 바꾸지 않고 유형 고유 위반만 돌려준다. BOM은 루트 개정·자품목 개정·하위 BOM 개정이 각각 RELEASED이거나 `plannedRevisionIds`에 있어야 하며 아니면 `COMPONENT_NOT_RELEASED`다. 최신 여부와 상태는 코디네이터가 검사한다.

## 6. 데이터 계약

**공통**: `pdm_scope`, `pdm_scope_member`는 `V202612230000__pdm_scope.sql`에 있고, `pdm_scope.owner_change_rule`(`MANAGER_ONLY`·`MANAGER_AND_OWNER`, 기본값 `MANAGER_AND_OWNER`)은 `V202612230020__pdm_scope_owner_change_rule.sql`이 더한다. 배포 순서와 SQL이 중간에 실패했을 때의 복구는 [owner-change-rule-deploy.md](owner-change-rule-deploy.md)에 있다. ID는 `VARCHAR(36)`, 시각은 `DATETIME(6)`, enum 열은 `@Enumerated(STRING)`과 `@JdbcTypeCode(SqlTypes.VARCHAR)`를 함께 쓴다. 가변 엔티티는 `VersionedEntity`를 상속한다.

**A**: `bom-schema-contract.sql`의 테이블·열·제약·인덱스를 같은 이름으로 만든다. 열은 더할 수 있고 빼거나 완화할 수 없다. 필수 사례 BOM-12가 실제 마이그레이션 결과를 이 파일과 대조한다.

- 라인의 `line_key`는 개정을 넘어 유지되는 계보 키다. 새 개정은 라인을 복사하며 키를 유지한다. PUT은 `line_key`로 대조해 UPDATE하고, 없는 키는 INSERT, 빠진 키는 DELETE한다. 요청에 없던 키가 오면 400이다.
- 하위 BOM의 루트 개정과 자품목 개정이 다르면 `COMPONENT_MISMATCH`다. DB의 복합 FK도 막는다.
- 순환은 개정이 아니라 **품목** 기준으로 막는다. 라인의 하위 트리에 루트 품목이 있거나, 루트 품목의 모든 상위 품목(역조회) 안에 자품목이 있으면 `BOM_CYCLE`이다. 공유 하위 조립품은 허용한다. 각 BOM의 최신 개정과 발행된 개정, 그리고 이들이나 저장하려는 라인이 하위 BOM으로 고정한 개정의 라인만 본다. 고정되지 않은 채 대체된 미발행 개정은 보지 않는다. 하위 BOM을 고정한 라인은 그 아래 한 경로에 같은 품목이 되풀이돼도 `BOM_CYCLE`이다. PUT에 담긴 모든 라인을 보므로 바꾸지 않은 라인도 같다.
- `BOM_UPDATED` 감사의 전후 값은 라인 수와 바뀐 라인의 바뀐 값이다. 감사 열은 1,000자이므로 다 담지 못하면 ` 외 N건`으로 남은 라인 수를 적는다.
- `PART_UPDATED` 감사의 전후 값은 이름·단위·설명이다. 설명이 700자를 넘으면 바뀐 곳이 보이는 부분만 적는다.
- 다른 BOM이 하위로 고정한 개정의 루트 개정을 바꾸면 409 `REFERENCE_IN_USE`다. FK 오류가 500으로 새지 않게 먼저 검사한다.
- 다른 범위의 자품목은 쓸 수 없다. 일반 생성의 `usage=MBOM` 요청은 400이다. EBOM의 하위로 MBOM을 고정하면 400 `COMPONENT_MISMATCH`다.
- 전개는 요청당 5,000개까지다. 넘으면 일부만 돌려주지 않고 400 `INVALID_INPUT`과 위반 `OUT_OF_RANGE`로 거절한다. 트리는 노드 수를 세고 `field=tree`다. 역조회는 전개하며 방문한 단계 수를 세고 `field=where-used`다. 여러 경로가 공유하는 하위 쪽 단계는 한 번만 세므로 응답의 경로 수나 `steps` 총합과는 다르다.
- 역조회(Where-Used)는 품목을 직접 쓰는 라인에서 시작해 그 BOM 개정을 `childBomRevisionId`로 고정한 상위 라인을 따라 올라간다. 상위 BOM의 행에 하위 BOM 개정을 고정하지 않은 경우(`childBomRevisionId == null`), 그 행을 통해 더 상위 조립품으로는 역조회가 이어지지 않는다.
- 트리 조회의 깊이는 서버 설정 `plm.pdm.bom.max-tree-depth`(환경 변수 `PLM_PDM_BOM_MAX_TREE_DEPTH`)로 제한한다. 기본값은 100, 범위는 1~5000의 정수이며 벗어나거나 비어 있으면 서버가 기동하지 않는다. 바꾸면 재시작해야 한다. 루트의 직접 자품목이 1레벨이다. 설정 레벨을 넘으면 자르지 않고 400 `INVALID_INPUT`과 위반 `OUT_OF_RANGE`(`field=tree`)로 거절하며, 404·403 판정이 먼저다. 요청 파라미터로는 바꿀 수 없다. 저장은 이 값으로 거절하지 않는다. 화면은 깊이로 거절되면 이유와 제한 값을 보여 주고 직속 행만 편집하게 하며 내보내기는 막는다. 깊이 초과는 위반 문구의 레벨 제한으로 노드 수 초과와 구분한다. 값을 크게 올리면 노드마다 경로를 담으므로 응답이 빠르게 커진다(한 줄 체인 측정값: 100단 245KB, 1000단 20MB, 5000단 490MB).

**B**: `pdm_document`(범위 내 번호 유일), `pdm_document_checkout`(PK `document_id`), 파일 메타는 core의 파일 메타를 쓴다. `pdm_eco`(범위 내 번호 유일), `pdm_eco_item`(UNIQUE `eco_id, entity_type, entity_id`), `pdm_ecn`(UNIQUE `eco_id`). `pdm_eco_item`은 A의 테이블이 아니라 `core_revision`만 FK로 참조한다.

- 문서를 만들면 파일 없는 A.1이 생긴다. 첫 체크인은 A.1에 파일을 붙이고, 다음 체크인부터 새 반복을 만든다. 릴리스 뒤에는 `NEW_REVISION`을 먼저 만들고, 첫 체크인은 그 개정에 파일을 붙인다.
- 체크인 메모는 파일이 들어간 개정의 `note`에 남는다. 첫 체크인에서 개정에 이미 메모가 있으면 그 메모 뒤에 줄을 바꿔 덧붙이고, 둘이 같으면 한 번만 적는다. 체크인 메모가 없으면 개정 메모를 그대로 둔다. 합친 길이가 1,000자를 넘으면 파일을 저장하기 전에 400 `INVALID_INPUT`과 위반 `OUT_OF_RANGE`(`field=note`)로 거절한다.
- 로컬 저장소는 `PdmVaultProperties`만 쓴다. 기존대로 local·test에서만 켤 수 있고 prod에서는 금지한다.
- 별도 공유 저장소는 기본 비활성이다. 로컬을 끄고 `plm.pdm.volume.provider=shared`, 전용 마운트 루트와 운영자가 준비한 식별자를 모두 지정한다. prod(자동 포함 mysql)와 실제 MySQL에서만 운영한다. 격리 시험은 test 단독과 `isolated-test=true`, 전용 임시 볼륨이 필요하다. [운영 조건과 대조 절차](../guide/operations.md#shared-volume)를 따른다. 동기화한 새 원본만 덮어쓰기 없이 원자적으로 게시한다. DB 롤백이 확정된 경우에만 해당 요청의 게시본을 정리하고 결과가 불명확하면 보존한다.
- 두 저장소가 모두 꺼져 있으면 문서 쓰기와 다운로드, 첨부 연결과 본문 조회는 404다. 첨부 목록과 해제는 가능하다. `storageKey`와 저장 경로는 응답·로그에 넣지 않는다. 파일은 20MB까지이며 넘으면 400 `FILE_TOO_LARGE`다. 다운로드는 저장 파일을 한 번 열어 길이와 해시를 확인한 뒤 스트림으로 보내고, 기록한 해시와 다르면 보내지 않고 500이다. 보내던 중에 파일을 읽지 못하면 오류를 덧붙이지 않고 연결을 끊는다.
- ECN 목록과 상세는 같은 범위의 RELEASED ECO와 각 대상의 발행 개정 소속을 확인한다. 저장된 이전 개정이나 발행 개정이 대상과 일치하지 않으면 해당 통지를 목록에서 제외하고 상세는 404로 응답한다. 발행된 ECO도 대상의 개정이 맞지 않거나 변경 통지를 확인할 수 없으면 ECO 목록에서 제외하고 상세는 404로 응답한다. MBOM 목록·상세에서 같은 범위, 같은 루트 품목의 발행된 EBOM을 확인할 수 없으면 원본과 대응 정보는 null이다.
- `GET …/ecns/{ecnId}/source-history`는 읽을 수 있는 범위에 발행된 ECN과 같은 범위의 RELEASED ECO를 확인한 뒤, 대상 순서대로 MBOM만 반환한다. `firstRelease`는 저장된 이전 개정 ID가 없을 때만 참이다. 개정의 소속·용도·루트 품목·발행 상태를 확인할 수 없으면 해당 쪽은 null, 원본만 확인할 수 없으면 그 쪽의 `source`만 null이다. 발행 대상의 번호·이름이 없을 때는 발행 개정이 고정한 루트 품목과 그 개정에서만 보충한다. 최신 개정 조회, 영향 재계산, 결재 근거 변경은 없다.
- ECO 대상의 번호와 이름은 최종 승인 때 `pdm_eco_item.released_number`·`released_name`(`V202612230018`)에 고정한다. 발행된 ECO와 ECN은 이 값을 보여 주므로, 문서 제목을 새 개정에서 바꿔도 그대로다. 초안과 결재 중에는 지금 값을 보여 준다.
- `GET …/ecos/{ecoId}/impact`는 저장된 대상의 영향을 조회할 때마다 계산한다(`PdmBomImpactSource`를 A의 `bom`이 구현한다). 품목은 변경 전 개정을 쓰는 같은 범위 EBOM의 상위 경로이며 각 BOM의 **최신 발행본**에서 출발해 그 구조가 실제로 고정한 하위 BOM 개정까지 따라간다. 그래서 맨 위는 언제나 최신 발행본이고, 빈 경로는 "어떤 BOM의 최신 발행본도 직접이나 하위를 거쳐 쓰지 않음"이다. 과거 발행 개정은 어떤 최신 발행본이 직접이나 하위를 거쳐 고정하고 있을 때만 나오며, 대상의 `supersededBomRevisionIds`에 그 개정 ID를 담아 "이전 개정을 통해 사용 중"임을 알린다. 아무도 고정하지 않은 과거 발행 개정, 작성·결재 중인 개정, 품목의 다른 개정, MBOM은 없다. BOM은 변경 전과 후의 직속 행 차이이고 규칙은 개정 비교와 같다. 저장된 변경 전 개정이 없으면 `FIRST_RELEASE`, 문서는 `NOT_APPLICABLE`이며 이때 목록은 비지 않고 null이다. 상한은 전개 5,000단계와 경로에 담는 단계의 합 20,000개이며 경로에만, ECO 전체에 한 번 적용한다(행 차이에는 상한이 없다). 걸려도 200이며 `partial`과 대상의 `PARTIAL`로 알린다. scopeVersion·감사·데이터를 바꾸지 않는다.
- **ECO 영향 근거**: 상신하면 같은 트랜잭션에서 위 영향을 다시 계산해 `pdm_eco_impact`(`V202612230023`, PK `approval_id`)에 결재 요청마다 한 건 저장한다. 범위 → ECO → 대상 → 결재를 잠근 뒤에 계산하므로 저장된 값은 상신 순간의 값이다. 상한에 걸려도 상신하고 `partial`로 남긴다. 고치거나 지우는 API는 없고, 반려나 회수 뒤 다시 상신하면 새 근거가 더해진다.
  - 저장 형식 1(`format_version=1`)의 `content`는 JSON `{"impact": EcoImpact, "rootPartNames": {rootPartRevisionId: 이름}}`이다. `EcoImpact`는 `openapi.yaml`의 같은 이름 스키마와 같다. 번호, 이름, 개정 표시, 상태, `supersededBomRevisionIds`가 모두 저장 당시 값이다. 경로가 많으면 수 MB라 MySQL `LONGTEXT`다. 대용량 ECO 영향 근거를 저장할 때는 MySQL 서버의 `max_allowed_packet` 설정이 저장할 JSON 크기보다 충분한지 함께 확인한다.
  - `BomLineView`의 `childBomRevisionLabel`·`childBomIteration`은 고정한 하위 BOM 개정의 이름과 반복 번호다. 저장 형식 1에 그대로 더했다. 하위 BOM을 고정하지 않은 행과 그 전에 저장된 근거에는 `null`로 보내지 않고 필드를 뺀다. 하위 BOM이 있는데 두 필드가 없으면 예전 근거다.
  - 저장된 근거는 고치지 않으므로 응답에 필드를 더할 때는 옛 근거를 읽을 수 있게 기본값을 두고, 의미를 바꾸거나 필드 또는 enum 값을 빼거나 이름을 바꿀 때는 형식 번호를 올려 옛 번호도 계속 읽는다.
  - `GET …/ecos/{ecoId}/approvals/{approvalId}/impact`로 읽는다. 다른 ECO나 다른 범위의 결재는 404이고, 이 기능 전에 상신한 결재는 200에 `impact: null`이다.
- `PDM_ECO_PUT`·`PDM_ECR_PUT` 감사의 전후 값은 제목·사유·대상 수와 대상 목록(`PART:P-100(A.1->B.1)`, BOM은 `EBOM`·`MBOM`)이다. 사유가 300자를 넘으면 바뀐 곳이 보이는 부분만 적는다. 대상은 바뀐 것부터 적고, 다 담지 못하면 ` 외 N건`으로 남은 대상 수를 적는다.
- ECN 번호는 `ECN-<ECO 번호>`다. ECO 번호는 이 접두사를 더해도 64자를 넘지 않도록 60자까지 받는다.

**ECR/ECO 분리(3-A)**: ECR은 "왜 바꾸는가", ECO는 "어떻게 바꾸고 발행하는가"다. `pdm_ecr`(`V202612230016`, UNIQUE `scope_id, number`와 `eco_id`)과 `pdm_ecr_item`(`V202612230017`, UNIQUE `ecr_id, entity_type, entity_id`)이 저장한다. `pdm_ecr_item`은 `core_revision`만 FK로 참조한다.

- 상태는 `DRAFT → IN_REVIEW → APPROVED`다. 반려·회수하면 `DRAFT`로 돌아가고 1에서 시작한 `draftRevision`이 1 오른다. 저장은 올리지 않는다.
- 대상은 이미 **발행(RELEASED)된** 품목·BOM·문서 개정이며 과거 발행 개정도 된다. 소속 확인 404는 ECO 저장과 같은 순서이고, 미발행(`REFERENCE_NOT_FOUND`)·중복(`DUPLICATE_VALUE`)·빈 상신(`REQUIRED`)은 400 `INVALID_INPUT`이다. 사유는 필수이며 1000자까지다.
- 결재는 공통 결재 엔진을 그대로 쓴다(`subjectRef.entityType=ECR`). **ECR 승인은 개정의 동결·발행과 ECN 생성을 하지 않는다.** 잠금 순서는 `pdm_scope → pdm_ecr → core_approval_request → core_approval_step`이다.
- 승인된 ECR에서 `POST …/ecrs/{ecrId}/eco`로 ECO를 **한 건만** 만든다. 편집 역할이면 누구나 만들고 만든 사람이 ECO 소유자다. 제목·사유를 복사한 대상 없는 DRAFT이며 새 개정은 자동으로 만들지 않는다. 생성·연결·두 감사 기록·scopeVersion 1 증가가 한 트랜잭션이다. 낡은 버전은 `STALE_VERSION`, 최신 버전의 재연결은 `INVALID_TRANSITION`, 번호 중복은 `DUPLICATE`이며 전체가 롤백된다.
- ECO 응답의 `ecrId`는 ECR 없이 만든 ECO에서 null이다. ECO 직접 생성은 그대로이며, ECO의 상태는 ECR의 상태를 바꾸지 않는다. ECR 응답의 `ecoStatus`는 연결 ECO의 현재 상태다.
- 감사: `PDM_ECR_CREATED`·`PUT`·`SUBMITTED`·`APPROVED`·`REJECTED`·`WITHDRAWN`·`ECO_LINKED`(접두사 `PDM_ECR_`). 상신·승인·반려·회수의 전후 값은 `상태 draftRevision=N`이다(#40 이전의 상신·승인 기록에는 상태만 있다). 상신 뒤 반려되어 내용을 고치면 처음 상신한 내용은 저장 감사의 전 값에 적힌 만큼만 남는다.

**품목 PDF·STEP 첨부(3-A, STEP은 #30)**: `pdm_part_attachment`(`V202612230015`, UNIQUE `part_revision_id, document_id`)는 `pdm_part_revision`, `pdm_document`, `core_revision`, `core_file_meta`를 FK로 참조한다. 파일을 새로 올리지 않고 Vault 문서의 개정·파일·SHA-256을 고정한다.

- 읽기는 범위 읽기 권한(멤버·ADMIN)이다. 연결·해제는 품목 소유자이며 편집 역할인 사용자가 최신 IN_WORK 개정에서만 하고, `If-Match`가 필수이며 감사 `PART_ATTACHMENT_LINKED`·`PART_ATTACHMENT_UNLINKED`를 남긴다. 중복 연결은 409 `DUPLICATE`, 낡은 버전은 `STALE_VERSION`, 그 밖의 개정은 `INVALID_TRANSITION`이다.
- 새 품목 반복·개정은 직전 개정의 연결을 같은 고정 값으로 복사한다. 해제는 연결 행만 지우고 문서와 파일은 남긴다.
- 저장 파일은 한 번만 열어 크기, 형식, 해시를 차례로 확인하고, 연 파일을 그대로 처음부터 스트림으로 보낸다. 확인한 뒤 같은 경로의 파일을 다른 파일로 바꿔치기해도 확인한 내용이 나간다(파일을 제자리에서 고쳐 쓰는 변경은 막지 않는다). 형식은 파일 이름의 확장자로 정하고 아래 조건과 20MB 상한을 연결과 본문 읽기 때 확인한다. MIME은 `;` 뒤 파라미터를 무시한다. 위반은 400이다. **악성 코드 검사가 아니다.** STEP의 내용(모델 구조, 치수)도 검사하지 않는다.
  - PDF: `.pdf` 이름, MIME(빈 값·`application/pdf`·`application/octet-stream`), `%PDF-` 시작.
  - STEP: `.step`·`.stp` 이름, MIME(빈 값·`model/step`·`application/step`·`application/x-step`·`application/octet-stream`), `ISO-10303-21;` 시작.
- PDF 본문은 `application/pdf`이고 `disposition`에 따라 화면에서 열거나 내려받는다. STEP 본문은 `application/octet-stream`이고 `disposition=inline`을 요청해도 `Content-Disposition: attachment`로 보낸다. 두 형식 모두 `nosniff`와 `private, no-store`를 붙인다.
- 첨부 응답의 필드는 두 형식이 같다. 화면은 `file.fileName`의 확장자로 구분한다.
- 저장소가 꺼져 있으면 연결과 본문은 404이고 목록과 해제는 된다.
- 본문의 `disposition` 값은 범위·소속(404)과 읽기 권한(403)을 확인한 뒤에 검사한다(400).
- 문서 개정의 발행 여부는 표시만 한다. ECO 대상과 품목 발행 조건은 바꾸지 않는다.

**BOM XLSX 내보내기(3-A)**: `GET …/boms/{bomId}/export?revisionId=`는 저장 없이 상세·트리 조회를 그대로 써서 시트 하나를 만든다. 형식과 열은 openapi.yaml이 기준이다. SQL·의존성 추가는 없다.

- REPEATABLE READ 읽기 전용 트랜잭션에서 개정을 먼저 확정하고 그 개정의 트리를 만든다. `revisionId`를 지정했는데 없으면 404다. scopeVersion·감사·데이터를 바꾸지 않는다.
- 행 수는 머리글을 빼고 루트 1행 + 전개 라인이다. 라인 상한은 트리와 같은 5,000개다. 내보내기의 레벨 상한은 트리 설정과 무관하게 100이다. 손상된 순환 데이터는 트리처럼 같은 하위 BOM 개정을 경로 안에서 다시 펼치지 않는다.
- 수량과 누계는 `BigDecimal`의 `toPlainString` 문자열이며 단위를 환산하지 않는다. 문자열은 원문 그대로 inline text로 넣어 수식이 되지 않는다. XML에 넣을 수 없는 문자는 `_xHHHH_`로 쓴다.
- 같은 데이터는 같은 바이트다. 작성 중인 고정 품목 개정을 고치면 그 개정을 쓰는 파일의 품명도 트리처럼 바뀐다.
- 화면은 보이는 BOM 개정 ID를 지정해 받는다. 저장하지 않은 초안, 충돌, 재조회 실패 상태에서는 받지 않는다.

**CAD 부품 목록 비교**: `POST …/boms/{bomId}/cad-comparison`은 CAD에서 내보낸 한 단계 부품 목록을 `bomRevisionId`로 지정한 EBOM 개정의 직접 라인과 비교한다. 형식과 예시는 openapi.yaml이 기준이다. SQL·의존성 추가는 없다.

- 읽기만 한다. 목록을 저장하거나 로그에 남기지 않고 데이터·감사·scopeVersion을 바꾸지 않는다. 하위 BOM은 펼치지 않는다.
- `If-Match`는 화면이 보여 준 scopeVersion이다. 빠지거나 형식이 틀리면 400, 현재 버전과 다르면 409 `STALE_VERSION`이다. 같은 읽기 시점의 버전과 비교만 하고 범위를 잠그지 않는다.
- 읽기 권한과 소속(404) 규칙은 BOM 상세와 같다. 개정은 상태와 관계없이 지정한 것만 쓰고 최신본으로 대체하지 않는다. MBOM은 400 `OUT_OF_RANGE`(`field=usage`)다. 용도와 행 검사는 권한, 소속, 버전을 확인한 뒤에 한다.
- 품번은 PLM 품번의 정규화(`PdmNumbers.canonical`)처럼 앞뒤 공백을 떼고 로캘과 무관하게 대문자로 맞춰 묶는다. 앞자리 0은 구분하고 그 밖의 글자는 바꾸지 않으며, PLM 품번 형식에 맞지 않는 CAD 품번도 거절하지 않는다. 묶음의 `partNumber`는 맞춘 표기이고 원문은 각 행의 `partNumber`에 있다. 어느 한쪽에서라도 맞춘 품번이 반복되면 그 묶음은 `DUPLICATE`이며 행을 짝짓거나 합치지 않는다. 한쪽에만 있으면 `CAD_ONLY`나 `EBOM_ONLY`다.
- 일대일이면 단위를 먼저 본다. 양쪽에 단위가 있고 대소문자를 무시해도 다르면 `UNIT_DIFFERENCE`이며 환산하지 않는다. 그 밖에는 수량을 `BigDecimal`로 비교해 `QUANTITY_DIFFERENCE`나 `MATCH`다. CAD 단위가 없으면 수량만 비교하고 응답의 CAD `unit`이 null이다.
- 묶음은 품번 순, 묶음 안은 CAD 행 번호순과 BOM의 행 순서다. CAD 행의 품번, 수량, 단위는 요청의 원문을 돌려준다.
- EBOM 행은 `lineKey`, `sortNo`와 그 라인이 고정한 자품목 개정(`childPartRevisionId`, 이름, 반복 번호), 비고를 담는다. 최신 품목 개정으로 바꾸지 않는다. 모두 같은 권한으로 읽는 BOM 상세의 값이며 라인마다 추가로 조회하지 않는다.
- CAD 행은 1~2,000개, 행 번호는 유일한 양수, 품번은 128자, 단위는 32자까지다. 수량은 정수부 18자리, 소수부 9자리 이하의 0보다 큰 10진수이며 부호·지수·천 단위 구분을 받지 않는다. 하나라도 어기면 전체가 400이고 일부 결과를 주지 않는다. `field`는 `rows[순번].필드`, 문구는 원본 행 번호를 담는다.

**MBOM**: `pdm_mbom_source`(PK `mbom_revision_id`)와 `pdm_mbom_line_map`(PK `mbom_revision_id, mbom_line_key, ebom_line_key`)이 원본 EBOM 개정과 행 대응을 저장한다(`V202612230022`, 구조는 `bom-mbom-extension.sql`과 같다). 업무 규칙은 [mbom.md](mbom.md)에 있다.

- `POST …/boms/mbom`은 같은 범위의 발행된 EBOM 개정 하나를 원본으로 고정해 같은 루트 품목의 MBOM을 만든다. 원본의 직접 라인을 새 `line_key`로 복사하고 1:1로 대응시키며, 원본이 고정한 하위 EBOM 개정은 그대로 둔다. 원본이 없거나 다른 범위면 404, EBOM이 아니면 400 `COMPONENT_MISMATCH`, 발행되지 않았으면 400 `COMPONENT_NOT_RELEASED`, 같은 루트의 MBOM이 있으면 409 `DUPLICATE`, 순환이면 409 `BOM_CYCLE`이다. 실패하면 아무것도 저장하지 않는다.
- 원본은 MBOM 개정마다 고정한다. 원본의 새 개정이 발행돼도 MBOM의 원본, 라인, 대응은 바뀌지 않는다. 더 나중의 발행본으로 옮기는 것은 최신 발행 MBOM에서 새 개정을 만드는 아래 `source-revisions` 요청뿐이며 기존 개정은 그대로다(기본으로 꺼 둔 `draft-source-corrections`는 별개다). 자동으로 따라가지 않는다.
- `PUT …/boms/{bomId}/mbom`은 MBOM 초안의 루트 개정, 라인, 원본 대응을 한 트랜잭션에서 교체한다. 소유자, `If-Match`, 상태 규칙은 일반 저장과 같다. 기존 라인은 `lineKey`, 새 라인은 요청 안에서 유일한 `clientLineId` 중 하나만 보내며, 응답의 `createdLines`가 임시 ID와 서버가 발급한 `lineKey`를 짝지어 준다. 대응의 대상이 저장할 라인에 없거나 원본 라인이 고정한 원본 개정에 없으면 400 `REFERENCE_NOT_FOUND`, 같은 대응을 두 번 보내면 400 `DUPLICATE_VALUE`다. 하위로는 MBOM이나 이미 발행된 EBOM만 고정할 수 있다(아니면 400 `COMPONENT_NOT_RELEASED`). 이 저장으로는 원본 개정을 바꿀 수 없다. 실패하면 아무것도 바뀌지 않는다.
- 대응이 바뀌면 `BOM_UPDATED`와 별도로 `MBOM_MAPPINGS_UPDATED` 감사에 전후의 대응 수와 더하고 뺀 수를 적는다.
- `POST …/boms/{bomId}/revisions`는 MBOM이면 원본 개정과 대응도 복사한다. 이전 개정의 대응은 바뀌지 않는다.
- 일반 `PUT …/boms/{bomId}`는 행 대응을 모르므로 MBOM이면 400 `OUT_OF_RANGE`(`field=usage`)다. EBOM에 `PUT …/mbom`을 써도 같다. 권한과 버전을 먼저 판정한다.
- 용도마다 순환을 따로 본다. EBOM은 EBOM만 본다. MBOM은 MBOM끼리의 품목 연결과, 하위로 실제로 고정한 개정만 따라가는 구조를 본다. 고정하지 않은 자품목의 EBOM은 펼치지 않는다. 저장과 발행 검사는 고치는 개정을 고정한 상위 MBOM의 품목이 하위 구조에 다시 나오는지도 본다. 별도 한도는 없다.
- `POST …/boms/{bomId}/source-revisions` accepts the reviewed `mbomRevisionId`, `sourceEbomRevisionId`, `targetEbomRevisionId` and `If-Match` scope version. Only the editing owner of the latest RELEASED MBOM can create this new IN_WORK revision. The target must be a later RELEASED revision of the pinned EBOM in the same scope with the same root part. The response is 201 with a versioned BomDetail. Hidden revisions return 404, unauthorized members 403, invalid targets or missing loss acknowledgment 400, stale or ineligible bases 409.
- Copy manufacturing rows, root and child pins unchanged. Carry every existing direct link whose engineering key, child part, child revision and child BOM revision survive. Require `acknowledgeLostLinks=true` for removed or replaced links. Never match by part number. Retain old pins and links. Record `MBOM_SOURCE_REVISION_CREATED` and advance the scope once. The comparison returns `sourceRootPartRevisionId` and `targetRootPartRevisionId` even for identical rows.
- `POST …/boms/{bomId}/draft-source-corrections` is an opt-in path for the latest IN_WORK MBOM and is off by default. See [mbom-draft-source-correction.md](mbom-draft-source-correction.md). `source-revisions` still accepts only the latest RELEASED MBOM. `source-diff` reports the server setting as `draftCorrectionEnabled`.
- `GET …/boms/{bomId}/source-diff`는 MBOM 개정(`mbomRevisionId`, 생략하면 최신)이 고정한 원본과 같은 EBOM의 다른 발행 개정(`targetEbomRevisionId`, 생략하면 최신 발행본)의 직접 라인을 개정 비교와 같은 규칙으로 비교하고, 바뀐 원본 라인마다 대응된 MBOM `lineKeys`를 준다. 새 원본 라인은 대응이 없고, 삭제된 원본 라인은 기존 대응을 보여 준다. 최신 발행본이 원본과 같으면 `NO_NEW_REVISION`, 다른 개정인데 차이가 없으면 `NO_CHANGE`, 아니면 `CHANGES`다. 읽기 권한과 404 규칙은 개정 비교와 같고 아무것도 바꾸지 않는다.
- `GET …/boms`와 역조회의 `usage`는 `EBOM`(기본값), `MBOM`, `ALL`이다. `MBOM` 역조회는 고정한 EBOM을 거치더라도 최상위가 MBOM인 경로만 준다. `ALL`은 EBOM 경로 뒤에 MBOM 경로를 이어 주고 5,000단계 상한 하나를 함께 쓴다.
- BOM 상세의 `source`, `lineMappings`, `unmappedSourceLineKeys`, `unmappedLineKeys`, `quantityComparisons`는 MBOM만 값이 있다. 수량 비교는 대응으로 이어진 라인 묶음마다 하나이며 묶음 전체의 품목 개정과 단위가 하나일 때만 합계를 낸다. 수량 차이와 대응이 없는 라인은 저장과 발행을 막지 않는다.
- 릴리스 검증은 MBOM이면 원본이 같은 루트 품목의 발행된 EBOM인지, 하위로 고정한 EBOM이 이미 발행됐는지(같은 ECO에서 함께 발행하는 것은 부족하다), 순환이 없는지 더 본다. ECO·ECN·ECR의 BOM 항목은 `usage`로 용도를 알리고 BOM이 아니면 null이다.

## 7. SQL 불변 규칙

- 위치는 `pdm/src/main/resources/db/migration/pdm`, 이름은 `V20261223HHmm__소문자_이름.sql`이다. `R__`, `U__`, 콜백, Kotlin·Java 마이그레이션은 쓰지 않는다.
- `migration-baselines.json`의 모든 커밋에 있던 SQL은 고치거나 지우거나 옮길 수 없다. 이 목록은 뒤에 추가만 한다.
- 마지막 등록 커밋 `9c05338`까지 SQL 31개를 고정했다. 항목의 `files`는 경로와 blob의 기록이고, 게이트는 `commit`의 트리와 비교한다. 새 SQL은 모든 모듈을 통틀어 저장소의 가장 높은 버전(현재 `plm-core`의 `202612230029`. 선택 적용용 `docs/pdm/optional/eco-cancel/V202612230030__pdm_eco_cancel.sql`은 기본 Flyway 경로 밖)보다 높아야 한다. 게이트는 등록한 커밋의 최고 버전까지 검사하므로, 등록하지 않은 구간을 고정하려면 그 SQL이 든 커밋을 `--base <SHA>`로 준다. CI의 `--base`에도 `9c05338`까지 포함해 `0018`~`0029`의 수정을 막는다.
- Wave 2 구현 중의 담당별 검사: A `--allow-range 202612230001-202612230009`, B `--allow-range 202612230010-202612230019`.
- `out-of-order=false`다. B 브랜치에서 만든 파일 H2(`.local/`)에 A의 낮은 버전을 나중에 적용할 수 없으므로, 병합 뒤에는 브랜치에서 쓰던 로컬 DB를 재사용하지 않는다.

## 8. 테스트 대역과 도구

`:pdm` 테스트는 상대 기능 없이 돌아간다. 실제 `PdmAccess`와 core를 쓰는 `@PdmJpaTest`가 기본이다.

```kotlin
@PdmJpaTest
@Import(EcoService::class, EcoApprovalSubject::class, EcoServiceTest.Fakes::class)
class EcoServiceTest(@Autowired val data: PdmTestData, @Autowired val eco: EcoService, @Autowired val parts: FakeReleaseTarget) {
    @TestConfiguration
    class Fakes { @Bean fun partTarget() = FakeReleaseTarget(PdmRefs.PART) }

    @Test
    fun `ECO-03 중간 승인은 릴리스하지 않는다`() {
        val scope = data.scope()
        val revision = data.revision(scope, PdmRefs.ref(PdmRefs.PART, "p1"))   // core 개정은 실제로 만든다
        parts.put(scope.id, ReleaseRevisionInfo(PdmRefs.PART, "p1", "P-1", "부품", revision.id, "A", 1, LifecycleState.IN_WORK))
        // …
    }
}
```

| 대역 | 용도 |
|---|---|
| `FakePdmAccess` + `@EnablePdmPortFakes` | DB 없이 권한·버전·호출 순서 확인. 경합 검증에는 쓰지 않는다 |
| `FakeReleaseTarget(type)` | B가 PART·BOM을, A가 DOCUMENT를 대신할 때. `violations`로 최종 승인 실패를 만든다 |
| `RecordingPdmApprovalSubject(type)` | 결재 콜백과 잠금 호출 순서 기록 |
| `FakeReferenceReader(type)` | 참조 해석. 고정 개정이 없으면 null |

앱 통합 테스트(`it/pdm/**`)는 `@PdmIntegrationTest`와 `PdmFixture`를 상속하고 대역을 쓰지 않는다. `sql`(SqlCountCapture)로 첫 SQL과 순서를, `race`로 경합을 확인한다.

**필수 사례**: `required-cases.json`의 `id`를 테스트 이름에 그대로 넣는다. 예: `` `BOM-01 간접 순환을 막는다` ``. 한 사례를 여러 테스트로 나눠도 되지만 하나 이상 성공해야 하고, 실패·스킵은 0이어야 한다.

## 9. 검증 명령

Windows PowerShell, 저장소 루트 기준. Java 21, Node 24, Python 3.12 이상이 필요하다.

```powershell
# 담당별 작업 중
.\gradlew.bat :pdm:test --tests "studio.plm.pdm.bom.*"
python tools/gates/migration_gate.py --allow-range 202612230001-202612230009

# 게이트 자체의 정상·위반 fixture
python tools/gates/tests/test_migration_gate.py
python tools/gates/tests/test_verify_results.py

# 담당별 완료 확인. 기존 하한과 고정 테스트를 검사하고 상대 담당의 필수 사례는 요구하지 않는다
python tools/gates/integration.py --stage wave1

# 통합 커밋. E2E와 모든 필수 사례까지 요구한다
python tools/gates/integration.py --stage integration --base <동결 SHA>
```

실행기는 SQL 게이트, 게이트 fixture, `gradlew clean check :plm-app:bootJar`, `npm ci`, Vitest, 프런트 빌드를 실행하고 종료 코드를 모두 확인한다. 통합 단계는 이어서 bootJar와 `dist`를 메모리 H2로 띄워 Playwright를 실행한다. 마지막에 이번 실행의 XML·JSON만 읽어 건수를 판정한다. 로그와 `summary.json`은 `.local/gates/<실행 ID>/`에 남는다.

CI는 같은 실행기를 `--part server`(E2E를 뺀 전부)와 `--part e2e`(bootJar·`dist` 빌드와 Playwright)로 나눠 `build-test`·`e2e` 작업에서 동시에 돌린다. 각 작업은 자기 결과만 판정하고, 필수 검사 `integration-gate`는 두 작업이 모두 성공해야 통과한다. 옵션 없이 실행하는 로컬 게이트는 전체를 실행한다.

- 8080이나 5173을 다른 프로세스가 쓰면 실패한다. 그 프로세스는 건드리지 않는다.
- Playwright 브라우저가 없으면 `npx.cmd playwright install chromium`을 먼저 실행하거나 `PLAYWRIGHT_CHANNEL`을 지정한다.
- `summary.json`의 `dirty`가 비어 있을 때만 그 SHA의 결과로 인정한다.
- 이 실행기는 `testMysql`, `verifyMysqlTestXml`을 실행하지 않는다. 실제 MySQL 8.0.40은 CI의 `mysql-8.0`이 PR과 `main`마다 빈 스키마에서 `:plm-app:testMysql`로 검증한다. 로컬에서는 [README](../../README.md)의 `verifyMysqlTestXml`을 쓴다.
- 기존 데이터가 있는 MySQL에서 확인한 마이그레이션은 `V202612230018`~`0020`이다(`MysqlFlywayTest`). 실제 운영 DB와 운영 배포는 확인하지 않았다.
