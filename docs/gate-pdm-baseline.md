# 게이트 PDM 기준선 설계 (#19)

> 결정된 설계 (2026-12-25, 오너). 코드 기준은 `main` `cdd0739`다. 기준선 조회(#18, PR #57)는 이미 `main`에 있다. #20이 지정·상신·감사 조회를(SQL `V202612230021`), #21이 최종 승인의 검증과 기준선 저장을 구현했고 화면은 #22가 구현한다.

## 1. 결정 요약

| 쟁점 | 결정 | 제외한 안과 이유 |
|---|---|---|
| 무엇을 고정할까 | 동일 PDM 범위 내 품목(PART) 또는 BOM(BOM)의 정확한 RELEASED 개정. 하나의 게이트에서 여러 PDM 범위의 대상은 가능하되 범위별 접근 권한을 확인한다. 지정 대상은 한 객체당 한 건. BOM에는 MBOM도 포함하며 화면에 용도를 표시한다. | 게이트 통과가 개정을 발행하는 것은 PDM 결재/권한/감사 침범. LATEST 링크만 저장하면 승인 중 참조가 바뀐다. |
| 지정 저장소 | PMS 전용 게이트 대상 + 결재별 스냅샷 (아래 표) | 범용 core_module_link/PINNED는 UI에서 권한에 따라 누락되고, 범용 링크 삭제·용도·기존 프로젝트/산출물 링크와 섞인다. 이를 필수 통과 조건으로 재사용하면 호출 경로마다 정책을 강제하기 어렵다. 링크는 단순 탐색용으로 유지. |
| 누가 지정/상신 | 현재 OPEN 게이트의 프로젝트 PM이면서 모든 지정 대상의 PDM 범위를 멤버 역할로 읽을 수 있는 사람 | PM 직책만 또는 시스템 ADMIN이라는 이유만으로 지정하면 PDM 권한 우회. |
| 승인 기준 | 상신 스냅샷 전체 검증, 결재자에게 PDM 읽기 권한을 추가 요구하지 않는다. 미인가 대상의 상세는 노출하지 않는다. | 결재자 권한으로 필터한 목록 사용, 서비스에서 임의 ADMIN Actor 생성, 사용자의 PDM 권한 부여는 모두 배제. |
| 최신성 | 지정 및 상신 시 정확히 현재 최신 발행본, 최종 승인에서 최신 발행 개정 ID 동일 검사. 새 초안/타 객체 변경은 영향 없음. 다르면 409 GATE_BLOCKED/EVIDENCE_CHANGED, 자동 대체 금지. | 과거 발행본 지정은 허용하지 않는다. 과거 발행본을 계속 허용하면 고정 의미는 성립하나 승인 중 발행된 최신 근거를 놓칠 수 있다. findLatest(최신 초안 포함) 비교는 불필요한 차단을 만든다. |
| 잠금 | 프로젝트 → 정렬한 PDM 범위들 → 정렬한 대상 마스터·개정 → 결재 요청·단계 → 기준선/감사. | 승인 콜백/참여자에서 처음 PDM 잠금을 잡으면 core 결재 잠금 이후가 되어 기존 PDM 쓰기 잠금 순서와 불일치. 읽기 검증만으로는 경쟁을 방지하지 못한다. |
| 통과 뒤 조회 | 프로젝트 읽기 권한으로 기준선 존재 확인. PDM 읽기 권한이 없으면 일반 '접근 제한된 항목 있음'만 표시하고 이름, ID, 개정, 개수를 주지 않는다. 제한된 항목이 몇 개든 응답에는 있다는 표시 하나만 둔다(예: `hasRestrictedItems: true`). | 숨겨 놓고 검증 성공으로 처리할 수 있고, 반대로 이름·UUID를 그대로 제공하면 업무 정보 노출. |

결정됨 (2026-12-25, 오너):

- 발행된 품목·BOM 개정 중 지금의 최신 발행본만 지정한다. 결재 중에 새 발행본이 나오면 통과를 막고(409) 다시 상신한다. 자동으로 바꾸지 않는다.
- 지정과 상신은 프로젝트 PM이면서 그 PDM 범위를 읽을 수 있는 사람만 한다. ADMIN이라는 이유만으로는 할 수 없다.
- PDM을 볼 권한이 없는 결재자도 승인할 수 있다. 상신자의 PDM 권한이 나중에 없어져도 결재는 계속된다.
- PDM 권한이 없는 사람에게는 이름, ID, 개정, 개수 없이 "접근 제한된 항목 있음"만 보여 준다.
- 한 게이트에 여러 PDM 범위의 항목을 담을 수 있다.

설계자가 정한 기술 불변식: 잠금·스냅샷·트랜잭션·실패 닫힘·권한 에러 마스킹. 지정 해제에 지정과 같은 권한을 요구하는 것도 설계에서 정했다.

## 2. 현재 코드의 근거와 대상 모델

- pms/src/main/kotlin/studio/plm/pms/gate/GateService.kt: GateRules.verify는 승인된 산출물 refs, changedEvidence, 표시 가능한 프로젝트/게이트/산출물 링크를 훅에 넘긴다. GateService.submit은 project 잠금 안에서 PM 확인→규칙→ApprovalEngine.submit→GateEvidence 저장→finishWrite 한다.
- plm-core/src/main/kotlin/studio/plm/core/link/ModuleLinkService.kt의 listFrom은 mapNotNull로 사용자 권한/대상 부재를 모두 목록에서 제거한다. resolve, create는 resolver 결과의 권한을 확인하며 pin 유무만 검증한다. PDM의 PdmObjectRefResolver.resolve와 PartReferenceReader/BomReferenceReader는 범위 읽기와 정확한 개정 일치를 확인하지만 발행 상태 자체를 일반 링크 계약으로 강제하지 않는다.
- plm-core/src/main/resources/db/migration/core/V202612220100__core_init.sql: core_module_link의 UNIQUE(source_module, source_type, source_id, relation, target_module, target_type, target_id)와 core_baseline_item의 PK(baseline_id, object_module, object_type, object_id)는 revision_id가 키가 아니므로 객체마다 하나의 개정만 담을 수 있다. 공통 링크를 쓰더라도 전용 관계 추가, 이동/제거 권한과 불변 스냅샷, 별도 비표시 검증 포트가 여전히 필요하다.
- pms/.../gate/Gate.kt와 pms/src/main/resources/db/migration/pms/V202612220200__pms_project_gate.sql의 pms_gate_evidence는 request_id + deliverable_id + revision_id. 산출물 FK/계약을 유지하며 PDM을 억지로 넣지 않는다.
- plm-core/src/main/kotlin/studio/plm/core/gate/GateSpi.kt: GateVerificationHook은 읽기만, GatePassParticipant는 쓰기 트랜잭션에서 확정 개정을 추가한다. GateServices.kt의 마지막 BaselineGatePassParticipant만 기준선 저장, RELEASED·ownerRef 일치·객체 중복 검사. 이미 통과한 기준선에는 항목을 추가하지 않는다.
- plm-app/src/test/kotlin/studio/plm/ArchitectureRulesTest.kt 및 PdmArchitectureRulesTest.kt: PMS/PDM 직접 의존 금지, 앱은 PDM api만 사용. 범용 계약 DTO/포트는 core, PMS는 전용 테이블 및 gate 생명주기, PDM은 scope/마스터/개정 조회·검증·잠금을 구현한다. 구현 어댑터는 PDM 내부 shared(유형별 포트를 통해) 또는 앱 조립 계층에 둔다. core에 PDM 구현 의존이나 분기 추가 금지.
- `GateService.baseline`은 산출물만 있으면 #18의 응답을 그대로 준다. 다른 항목이 있으면 `GatePdmBaseline` 형식으로 읽을 수 있는 항목(BOM은 `usage` 포함)만 주고, 나머지는 모르는 유형까지 `hasRestrictedItems: true` 하나로 알린다.
- `ProjectService.audit`은 프로젝트 읽기 권한만 확인하고 `subjectRef`를 가리지 않았다. #20이 함께 바꿨다.

### 논리 저장 계약 (DDL 아님)

| 테이블 후보 | 데이터·불변식 |
|---|---|
| pms_gate_pdm_target | gate_id(FK), target_module=PDM, target_type=PART/BOM, target_id, revision_id, pdm_scope_id(서버 검증한 소속), 생성자/시각. UNIQUE(gate_id,target_module,target_type,target_id). 개정 ID와 객체 소속은 core_revision 복합키 기반 FK 또는 동등한 영속 제약 사용; PDM 테이블 직접 FK/엔티티 의존 금지. |
| pms_gate_pdm_evidence | approval_request_id(FK), 같은 대상·개정·scope_id의 불변 복사, 지정 당시 발행 상태와 상신 시 latestReleasedRevisionId 검증. UNIQUE(request_id,target_module,target_type,target_id). 승인/반려/회수 후 스냅샷은 보존. 대상 삭제가 결재 이력을 삭제하지 않음. |
| core_baseline_item (기존) | PMS 산출물과 정확히 같은 PDM refs를 함께 기록. 별도 DB 상태 전이나 자동 발행 없음. |

대상과 스냅샷에 서로 다른 scopeId/ownerRef가 주입되지 않도록 서버가 실제 소속으로 결정한다. body의 scope가 있더라도 비교할 뿐 신뢰하지 않는다. 게이트가 없는 프로젝트/다른 프로젝트 gateId 및 대상 존재 여부 검사는 권한 안내를 지켜 처리. 상신 완료 뒤 활성 request의 스냅샷은 변경 없이 유지되며 OPEN으로 돌아온 후에만 대상을 바꾸고 재상신한다. 기존 게이트에 대상이 없으면 빈 목록이며 원래 필수 산출물 규칙, 응답, baseline이 그대로 적용된다.

API (#20): GET .../projects/{projectId}/gates/{gateId}/pdm-targets (전용 형식 `projectVersion`, `items`, `hasRestrictedItems`; 읽을 수 없는 대상은 항목과 `targetId`를 주지 않고 접근 제한 표시 하나만 둔다. 읽을 수 있는 BOM에는 `usage`를 준다); POST 동일 경로(정확 entityType, entityId, revisionId, If-Match); DELETE 동일 경로/{targetId}(If-Match, 204 대신 기존 ProjectWriteResponse로 새 projectVersion 포함). 공식 URL prefix는 /api/v1. 삭제 대상 역시 권한 검사, 허용되는 현재 OPEN 단계만. 지정/해제 audit는 프로젝트 범위에서 사용자·gate·실제 PDM 참조를 기록한다. 프로젝트 감사 조회도 #20에서 같은 전용 형식으로 바꿨다(기존 필드와 여러 API가 쓰는 `ProjectItemsResponse`는 그대로다). PDM 참조가 있는 기록은 그 범위를 읽을 수 있는 사람에게만 주고, 나머지에게는 행별로 가리지 않고 접근 제한 표시 하나만 준다(행 수로 개수가 드러나지 않게). 임의 ID 목록 기반 사용자 비권한 조회 API를 만들지 않는다.

지정 요청은 PDM을 잠그지 않아도 된다. 최신성은 상신 때 다시 확인한다. PDM 읽기 검사(404)는 중복 검사(409)보다 먼저 해서 이미 지정된 대상이 드러나지 않게 한다.

### 역할별 권한

| 행위자 | 지정/해제 | 상신 | 최종 승인/반려 | 대상/통과 기준선 조회 |
|---|---|---|---|---|
| 현재 프로젝트 PM + 해당 PDM 범위 멤버 | 현재 OPEN만 | 모든 지정 대상 재검증 후 가능 | 기존 결재선 규칙상 불가(자기 결재 불가) | 해당 권한 범위의 상세 |
| PM이나 해당 PDM 범위 멤버 아님(ADMIN 포함) | 404 | 지정된 대상이 있으면 버전 확인보다 먼저 403(위반 목록은 비움), 대상 없음은 기존대로 | 불가 | 마스킹. ADMIN은 조회 가능 |
| 프로젝트 APPROVER + 해당 PDM 읽기 | 불가 | 불가 | 현재 순번이면 가능, 스냅샷 전체 검증 | 권한 있는 대상 상세 |
| 프로젝트 APPROVER, PDM 읽기 없음 | 불가 | 불가 | 현재 순번이면 가능, 스냅샷 전체 검증 | 마스킹, 실패도 일반 메시지 |
| 프로젝트 MEMBER/VIEWER | 불가 | 불가 | 불가 | 프로젝트 읽기와 PDM 읽기 교집합; 아니면 마스킹 |
| ADMIN, 프로젝트 PM/APPROVER 아님 | 직접 지정/결재 불가 | 불가 | 불가 | 기존 requireRead의 ADMIN 읽기 범위 정책만, 쓰기 우회 없음 |
| 프로젝트 읽기 불가, PDM만 읽음 | 불가 | 불가 | 불가 | 403 또는 기존 404; gate/target 정보 없음 |

지정·해제·상신에 필요한 PDM 읽기 권한은 그 범위의 멤버 역할이 있을 때만 인정한다(`PdmReadScope.role != null`). ADMIN의 전체 읽기는 조회에만 쓴다. 프로젝트 PM인 ADMIN도 PDM 멤버가 아니면 거절한다.

근거: ProjectAccessService.requireRead/lockForWrite/requirePm, GateService.validateApprovers, PmsDecisionHandler.requireDecider, PdmAccessService.requireRead/findReadable이 서로 다른 역할 모델을 사용한다. 상신자 자격을 상신 순간 실제 검증·감사하고 이후 승인을 상신자 Actor로 대리하지 않는다. 상신자의 PDM 권한이 나중에 없어져도 결재는 계속된다. 봉인한 대상 전체를 내부에서 검증하며 결재자에게 노출하지 않는다. 승인은 별도의 프로젝트 권한이다.

PM이 PDM 권한을 잃으면 그 대상이 있는 게이트는 상신도 대상 해제도 할 수 없다. 그 PDM 범위의 관리자(MANAGER)가 PM을 멤버로 넣으면 풀린다.

## 3. 잠금·검증 사슬

현재 PDM 쓰기 경로를 비교한다.

| 진입점 | 실제 현재 순서 |
|---|---|
| PartService.put/createRevision, BomService.put/createRevision | PdmAccessService.lockForWrite(scope PESSIMISTIC_WRITE) → 품목/BOM 마스터 → 최신 core_revision, 이후 라인 변경 → finishWrite |
| EcoService.submit | scope → ECO → PdmReleaseCoordinator.lock(유형 정렬, 마스터 ID 정렬, revision ID 정렬) → ApprovalEngine.submit → freeze |
| PdmApprovals.kt의 PdmApprovalDecisionHandler.decide | scope → EcoApprovalSubject.lockForDecision(ECO + coordinator 잠금) → ApprovalEngine.decide(request→step) → 발행/감사/finishWrite |
| PMS 결재 | PmsDecisionHandler.decide에서 project lock/멤버, 현재 대상 확인 → ApprovalEngine.decide(request→step) → 마지막 승인 GateApprovalHandler.onApproved → GatePassChain → project finishWrite |

PDM 소스의 shared/PdmScopeService.kt와 api/PdmTypes.kt는 PMS 연결 없는 PDM 범위 모델이다. 현재 PDM 쓰기에 PMS 프로젝트 잠금으로 돌아가는 경로가 없다는 근거는 pdm/src/main/kotlin의 PMS 참조 및 구조 테스트 검토다. 다만 MySQL FK/인덱스 범위·잠금 오류까지 정적 조사로 없다고 증명할 수는 없다. 새 경로는 반대 방향(PDM scope 후 PMS project)을 금지하고 검증 시 동시성 테스트로 확인한다.

잠금 순서(상신과 최종 승인에서 같은 규칙):

1. PMS 프로젝트 root를 기존 lockForWrite(..., actor, expectedVersion)로 잠그고 해당 gate 및 PM/결재 권한·상태·If-Match 확인. 상신은 선택 목록 전체, 최종 승인은 활성 request의 **원본 스냅샷 전체**를 적재한다 (권한으로 거르는 listFrom 미사용). 대상 없음은 기존 경로.
2. 대상 scope ID를 중복 제거 후 정규 ID 오름차순으로 모두 잠근다. 정확한 소속을 잠금 후 확인한다. 이때 PdmAccess.lockForWrite는 PDM 멤버 필요·finishWrite 강제·scopeVersion 증가를 요구하므로 호출하지 않는다. 내부 게이트 검증 전용 lock/read 포트(MANDATORY, PESSIMISTIC_WRITE, scope 잠금일 뿐 쓰기 없음)로 구현한다. 공개 조회/쓰기 API나 사용자 서비스에 일반 우회 포트를 제공하지 않는다. 대상 집합은 gate+active request에 결박하고 게이트 권한 확인 후에만 내부 호출.
3. 범위→유형→마스터 ID→개정 ID 오름차순으로 PDM release coordinator의 순서를 맞춰 잠근다. 최신 발행 확인은 해당 마스터가 잡힌 뒤 현재 커밋을 보는 locking/current read로 확인한다. MySQL REPEATABLE READ에서 프로젝트 선행 일반 읽기가 오래된 snapshot을 고정할 수 있으므로 단순 findLatestReleased 또는 이미 관리 중인 Hibernate 엔티티 캐시만 믿지 않는다. 필요한 잠금 쿼리/refresh와 트랜잭션 범위를 #21에서 증명한다. PDM 최신 RELEASED ID, core revision owner, 상태, scope를 모두 대조.
4. 상신은 검증 후 ApprovalEngine.submit→기존 산출물 evidence + PDM evidence 저장. 최종 승인에서는 PmsDecisionHandler에서 위 잠금/대조를 **engine.decide 전에** 준비. 기존 ApprovalEngine가 요청→단계를 잠그고 현재 순번을 재검증한다. 프로젝트 root가 있으므로 현재 요청은 동시 변경되지 않는다. 중간 승인 및 반려/회수는 PDM 발행 변경을 이유로 막지 않으므로 반려/정정이 가능하다.
   구현(#21): 마지막 순번의 결재자가 승인할 때만 `GatePdmTargetService.lockForFinalApproval`이 `GateTargetSource.lockSealed`를 부른다. 고정한 목록이 게이트의 지정 목록과 다르거나 대상이 그 범위에 없으면 일반 위반으로 막는다. 막힌 이유의 상세는 범위를 잠근 뒤 커밋된 멤버로 다시 확인한 사람에게만 준다. 확인을 마친 목록은 트랜잭션에 묶어 두고, `PdmGatePassParticipant`는 그 목록과 `GatePassContext.targets`가 같을 때만 기준선에 더한다.
5. GateApprovalHandler.onApproved는 기존 산출물 검증 후, PDM 참여자가 같은 트랜잭션에서 잠금/검증한 스냅샷을 GatePassContext에 추가한다. GateVerificationHook에 보여 주는 링크는 기존 가시성의 보조 정보일 뿐 필수 대상 근거 아님. PDM 참여자가 잠금 없이 호출되거나 snapshot 준비 실패/수량 불일치/중복이면 실패 닫힘. 참여자는 core 기본 참여자보다 먼저, PDM 상태변경·감사·scopeVersion 증가 없음. BaselineGatePassParticipant→gate PASSED/project 단계 변경→approval audit→project finishWrite 모두 한 트랜잭션이다. AFTER_COMMIT 통지에는 성공 커밋만 사용. core의 `BaselineGatePassParticipant` 위반은 `entityId`를, `GatePassedEvent.revisionRefs`는 전체 ref를 담는다. PDM 대상이 core 검사에서 실패해도 권한 없는 사용자에게는 4절의 일반 메시지로 바꿔 응답하고, 이벤트를 외부로 보낼 때는 PDM ref를 가린다(지금 `main`의 제품 코드에는 이 이벤트의 구독자가 없다).
6. 실패는 RuntimeException 전달로 전체 롤백한다. 프로젝트 버전, 결재 단계/요청, gate/status, 기준선, 성공 감사, PDM 버전/상태 모두 변경 없음. 성공하면 PMS projectVersion만 정확히 +1. PDM을 검증하기 위한 잠금은 쓰기가 아님(버전 변화 없음).

## 4. 오류 계약 (기존 enum 사용)

| 상황 | HTTP/code, violation | 주의 |
|---|---|---|
| 인증 없음 / 프로젝트 권한 없음 | 401 UNAUTHENTICATED / 403 FORBIDDEN | 대상 세부 정보 미제공 |
| gateId가 없거나 다른 프로젝트 | 404 NOT_FOUND | 기존 GateAccessService |
| 지정 대상/개정 없음, 다른 객체 또는 scope 불일치, PDM 멤버 아님 | 지정·해제는 동일 404 NOT_FOUND, 상신은 403 FORBIDDEN | 존재 여부를 구분하지 않음. 상세 미표시. 상신의 403은 위반 목록이 비어 있음 |
| 읽을 수 있지만 미발행 / 최신 발행 개정 아님 | 400 INVALID_INPUT + COMPONENT_NOT_RELEASED / REVISION_NOT_LATEST | 대상·개정 정확히 식별된 이후. PIN_REVISION_REQUIRED는 revisionId 생략 |
| 같은 객체(동일/다른 개정) 중복 지정 | 409 DUPLICATE | 새 개정 지정은 OPEN에서 명시적 제거 후 추가 |
| IN_REVIEW/PASSED/비현재 대상 수정 | 409 INVALID_TRANSITION (결재 중은 APPROVAL_PENDING 허용하지 않고 계약 통일) | 기존 상태로 실패 |
| If-Match 누락·잘못 / 버전 불일치 | 400 INVALID_INPUT + IF_MATCH_REQUIRED/IF_MATCH_INVALID 또는 409 STALE_VERSION | 자동 재시도 금지 |
| 상신 시 현재 대상 무효/최종 근거 변경, 누락, 중복 | 409 GATE_BLOCKED + EVIDENCE_CHANGED (미발행은 COMPONENT_NOT_RELEASED) | 읽기 권한 없는 사용자에게는 일반 메시지와 gateId만. PDM ID/이름/개정/범위/건수 누설 금지 |
| 잠금 시간 초과/DB 직렬화 실패 | 409 LOCK_CONFLICT (기존 PersistenceExceptionClassifier의 분류에 해당하는 경우) | 다시 조회 후 사용자 재시도. 성공 로그 없음 |

근거: plm-core/.../common/ErrorCodes.kt, PlmException.gateBlocked, plm-app/.../web/PersistenceExceptionClassifier.kt. 새로운 enum이나 OpenAPI 변경은 본 조사에서 하지 않는다. 기존 hook의 위반 값은 표시 권한과 검증 전체를 구분하고, 비가시 항목 수·정확한 원인을 유출하지 않는다. 스냅샷을 볼 수 있는 PM의 실패 상세는 해당 대상 권한을 다시 확인한 후만 제공.

`GET /gates`와 `/check`의 결과는 잠금 없는 참고 값이며 PDM 대상의 최신성도 확인한다. 읽을 수 있는 사람에게 주는 PDM 위반에는 `field: "pdmTargets"`를 넣어 산출물 위반과 구분하고, 권한 없는 조회자에게는 `entityId` 없는 일반 위반 `HOOK_VIOLATION` 하나만 준다. 결재 중인 게이트는 상신 때 고정한 목록을 확인한다. 최종 승인의 409도 같은 형식이다.

## 5. 합성 시나리오와 후속 수락 조건

A. PDM 권한 없는 마지막 결재자: PM(두 대상 범위의 멤버)이 PART A.1/BOM B.1 발행본을 지정, 상신 R1에 두 대상 저장. 프로젝트 APPROVER가 PDM 비멤버이어도 PDM 내부 검증 포트는 R1 전체를 잠그고 검증한다. 두 대상 모두 최신 RELEASED면 기존 산출물 + 두 PDM refs가 정확히 하나의 기준선으로 커밋, 승인자는 UI와 실패 내역에 PDM ID를 못 본다. listFrom이 빈 배열인 것은 대상 0건으로 간주하지 않는다.

B. 승인 직전 BOM B.2 새 발행: R1이 B.1이며 ECO가 먼저 범위 잠금을 잡아 B.2를 발행하고 커밋하면, 뒤에 온 게이트가 범위를 획득한 뒤 현재 B.2를 읽어 EVIDENCE_CHANGED 409. 결재는 PENDING, gate IN_REVIEW, baseline 없음, PMS/PDM 버전과 성공 감사 변경 없음. 결재자 반려 또는 상신자 회수→OPEN→B.1 제거·B.2 지정→새 요청 상신→승인. R1은 보존. 반대로 게이트가 범위 잠금 먼저 잡으면 B.1 기준선이 커밋되고 ECO는 다음에 B.2를 발행; 기준선은 B.1 불변. 관련 없는 C의 변경이나 B의 새 IN_WORK 초안만으로는 차단되지 않음.

C. 같은 request 동시 최종 승인: 프로젝트 잠금으로 직렬화. 첫 승인 한 건, 같은 If-Match 두 번째는 STALE_VERSION 또는 기존 결정 권한/전이 검사, baseline UNIQUE 한 건. DB 잠금 만료/참여자 예외는 전체 롤백. 두 프로젝트가 서로 다른 순서로 같은 PDM 범위 둘을 지정해도 정렬한 scope 순서로 잠근다.

| 후속 이슈 | 추가 수락 조건 |
|---|---|
| #20 | 이중 권한+OPEN/If-Match, 동일 객체 중복, 다른 범위·없는·비인가 개정 indistinguishable 404, 모든 지정 대상으로 상신 snapshot, 실패 시 audit/version/record 없음. PDM 권한이 없는 멤버의 대상 목록, 감사, 오류 응답에 PDM 유형, ID, 이름, 개정, 개수가 없다(`ProjectService.kt`의 감사 조회 포함). 프로젝트 PM인 ADMIN이 PDM 범위의 멤버가 아니면 지정과 상신이 거절된다. #21 전까지 PDM 대상이 있는 요청의 최종 승인은 409 `GATE_BLOCKED`로 막고 전체를 되돌린다. 반려와 회수는 가능하다. #21이 이 차단을 실제 검증으로 바꾼다. 기존 PMS-only 동일. |
| #21 | A/B/C를 H2 + 실제 MySQL 8.0 독립 연결로 재현. 특히 ECO 선행 커밋을 current read로 확인, 역순에서는 고정 유지. 잠금 타임아웃과 참여자 예외, 중간 승인/반려·회수, 성공 PMS 버전 +1/PDM 변화 0. 기준선/결재/감사 함께 롤백. 권한 없는 멤버의 기준선 응답에는 접근 제한 표시만 있다. `docs/openapi.yaml`의 `GateBaselineItem`과 응답 계약을 함께 바꾼다. 구조 테스트 그대로. |
| #22 | 권한별 버튼; 서버가 가려 보낸 값을 표시하고 화면에서만 숨기지 않는다. 비인가 PDM 항목의 ID/이름/개정/상세 링크 없음. 409 후 사용자 재조회, 직접 승인 권한/실패 이유를 읽기 권한에 따라 표현. stale 응답 차단, 대상 없는 게이트 기존 화면. E2E A/B 흐름. |

설계 조사에서 확인한 것: A/B/C의 결과가 결정된 규칙 아래에서 하나로 정해지며 기존 코드에서 확장 지점과 권한/잠금 차이를 확인했다. 아직 확인하지 못한 것: 실제 쿼리·마이그레이션·MySQL 잠금 및 화면 구현. 해당 검증은 #20~#22의 일회용 DB 및 합성 데이터에서 한다.
