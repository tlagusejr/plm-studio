# MBOM 업무 규칙 및 데이터 계약 (#23)

> 결정된 업무 규칙 (2026-12-25, 오너). 코드 기준은 `main` `cdd0739`다. 이 문서는 기존 EBOM/SQL/테스트를 바꾸지 않는다. #24가 저장 모델, 생성, 조회, 발행 검사를 구현했고(SQL `V202612230022`), #25가 라인과 대응의 저장, 새 반복과 개정을 구현했다. #26과 #27이 나머지를 구현한다.

## 1. 업무 결정

| 쟁점 | 결정 | 제외안과 이유 |
|---|---|---|
| 원본 | 동일 PDM 범위·동일 루트 품목의 정확한 RELEASED EBOM 개정 하나 | 미발행/최신 자동 추적은 수정 중 구조가 제조 문서에 따라 들어오고 추적성이 깨짐. 다른 범위·MBOM 원본은 경계 침범. |
| 원본 갱신 | 일반 반복/개정은 원본을 그대로 복사한다. 원본 변경은 최신 발행 MBOM에서 명시적으로 새 개정을 만들 때만 허용한다. | 최신판 자동 rebasing은 과거 근거와 변경 이력 소실. #26의 비교는 읽기 전용이고, 전환은 비교를 검토한 뒤의 별도 요청(`POST /boms/{mbomId}/source-revisions`)이다. |
| 생성 | 신규 MBOM 뷰 1개, 원본의 루트 개정과 **직접 행**을 새 계보 키로 1:1 복사. 원본 EBOM의 고정 sub-BOM은 우선 그대로 유지 | 3단 전체를 평탄화하면 계층과 누계 의미가 사라짐. 모든 하위 MBOM을 재귀 생성하면 복사량 폭발 및 기존 하위 MBOM/소유자 충돌. |
| 하위 고정 | EBOM→EBOM만 기존대로. MBOM→MBOM 또는 명시적 RELEASED EBOM 고정 허용, 선택 없으면 leaf. 이미 고정한 EBOM 하위 개정을 최신본/MBOM으로 자동 교체 금지 | MBOM→EBOM 금지 시 3단 원본의 초기 1:1 복사를 유지하려면 모든 하위 MBOM을 동시에 생성해야 한다. 양방향 자유 링크는 EBOM 독립성 훼손. |
| 제조 전용 | 같은 PDM 범위의 등록 품목을 MBOM에 추가 가능(원본 행 매핑 없으면 '원본 없음' 표시), EBOM은 변경 없음 | 모든 제조 품목에 원본 강제 시 포장·부자재 등 표현 불가. 임의 이름만으로 품목 생성은 기존 품목/개정 무결성 훼손. |
| 발행 | 기존 ECO의 BOM 대상 유형, scope 승인/동결/발행/ECN 흐름 재사용 | MBOM 별도 승인 엔진 및 별도 lifecycle은 권한·감사·결재 중 상태 보호 중복. |
| 행 대응 | revisionId + lineKey 다대다. 나누기(1:N), 합치기(N:1), 매핑 없음·미대응 소스 모두 허용. 원본과 제조 행 FK 검증 | 순서/자품목 ID로 조인하면 동일 품목 중복 행과 개정 이동을 구별 못함. 품목 ID 동일함을 매핑의 필수 조건으로 강제하면 대체·제조 재구성이 불가. |
| 수량 | 단위/환산 없이 전체 수량 보존 강제 금지. 같은 품목·개정·단위끼리 직접 행 단순 분할/병합일 때만 경고/확인용 합계를 계산(비교 대상이 확실한 연결 성분 단위). 다른 품목·단위·공정 변환은 '비교 불가'로 표시 | 다대다의 각 간선에 배분 수량이 없고 단위 환산도 범위 밖이므로 전 행 합계 일치 검사나 ECO 발행 강제 조건은 잘못된 수량 정합성을 주장. |
| 조회 호환 | 기존 EBOM-only GET의 기본 동작 유지, 명시 usage=MBOM/ALL로 새 목록/역조회 제공. 직접 BOM ID 상세/트리/비교/엑셀은 해당 용도 사용 | 기존 목록에 MBOM 자동 혼입 시 EBOM 생성/편집 picker와 where-used 결과/상한이 바뀜. |

결정됨 (2026-12-25, 오너):

- 원본은 같은 범위, 같은 루트 품목의 발행된 EBOM 개정 하나로 고정한다. 첫 버전(#24~#27)에는 원본을 새 EBOM 개정으로 바꾸는 기능이 없었고, 이후 아래 「원본 전환」을 더했다. 한 MBOM 개정의 원본이 바뀌지 않는다는 결정은 그대로다. 작성 중인 MBOM의 원본 정정은 아직 결정되지 않아 기본으로 꺼 둔다([mbom-draft-source-correction.md](mbom-draft-source-correction.md)).
- MBOM의 하위로 MBOM이나 발행된 EBOM을 고정할 수 있다. EBOM의 하위로 MBOM은 고정할 수 없다.
- 발행은 기존 ECO로 한다.
- EBOM에 없는 제조 전용 품목을 허용하고 "원본 없음"으로 표시한다. 일부러 넣은 품목과 아직 연결하지 않은 행은 구분하지 않는다.
- 수량 차이, 원본 없음, MBOM에 연결되지 않은 원본 행은 경고만 하고 저장과 발행을 막지 않는다.
- `docs/pdm/required-cases.json`에 MBOM 전용 생성 사례를 추가하는 것을 승인한다. 기존 `BOM-08`(일반 생성 요청의 MBOM은 400)과 다른 기존 사례는 바꾸지 않는다.

코어/DB 무결성·권한·성능 상한은 설계 불변식이다.

### 원본 전환

원본은 MBOM **개정마다** 하나이며 바뀌지 않는다. 전환은 기존 개정을 고치지 않고 원본이 다른 새 개정을 만든다.

| 항목 | 기본 동작 |
|---|---|
| 시작 조건 | MBOM의 최신 개정이 RELEASED이고 요청자가 편집 역할인 소유자다. 화면이 검토한 MBOM 개정, 원본 개정, 범위 버전이 저장된 값과 같아야 하며 다르면 409다. |
| 대상 | 같은 EBOM에서 지금 원본보다 나중에 만든 RELEASED 개정. 최신일 필요는 없다. 이전 개정, 미발행 개정, 다른 EBOM은 400이다. |
| 유지 | 루트 품목 개정, 제조 행과 `lineKey`, 수량, 하위 BOM 고정. 원본의 수량 변경을 제조 행에 반영하지 않는다. |
| 대응 | 원본 행의 `lineKey`, 자품목, 자품목 개정, 하위 BOM 개정이 모두 같은 것만 이어 간다. 삭제되거나 교체된 행의 대응은 빠지며 `acknowledgeLostLinks=true`가 없으면 400이다. 품번으로 다시 짝짓지 않는다. 새 원본 행은 대응 없이 남는다. |
| 결과 | IN_WORK인 새 개정. 이전 개정의 원본과 대응은 그대로다. 발행은 기존 ECO를 쓴다. |
| 이력 | 발행하면 ECN의 원본 이력이 이전·발행 MBOM 개정과 각각의 원본을 보여 준다. 그 ECN의 대상만 다루고 이후의 전환은 앞선 이력을 바꾸지 않는다. |

새 EBOM 발행을 자동으로 따라가는 것, 빠진 대응을 자동으로 잇는 것, 과거 원본으로 되돌리는 것은 기본 동작이 아니며 승인된 규칙도 없다. 이런 선택 기능을 따로 제안하면 기본 꺼짐으로 두고 이 표와 구분해 적는다.

## 2. 코드 조사: 용도가 섞이는 경로와 보존 조건

아래 파일 경로는 저장소 기준. 현재의 MBOM 관련 enum/DB는 준비된 것일 뿐 동작 구현은 아니다.

| 현재 위치 | 지금 동작 | 바꿀 내용 및 EBOM 보존 |
|---|---|---|
| pdm/.../bom/BomService.kt list, create, get; Bom.kt PdmBomViewRepository.findAllByScopeId/findIdsByScopeId | 목록 전체 scope; create는 input.usage != EBOM을 400; UNIQUE(scope,rootPart,usage) | 기본 목록/기존 POST EBOM 유지. usage 필터 후 summaries, MBOM 전용 생성 계약으로 정확 원본 요구. 명시한 BOM ID는 해당 용도 그대로 조회. |
| BomService.put, validateLines, requireLineReferencesInScope, requireChildBom | 범위, 품목/개정 일치 검사, child BOM rootPart/rootRevision 일치 검사. 용도 검사 없음 | 검증에 부모/하위 BOM usage 전달. EBOM→MBOM 거부; MBOM→EBOM은 RELEASED만; MBOM→MBOM은 기존 초안 편집 및 ECO 릴리스 규칙. #25의 원본 매핑과 구조 갱신을 한 트랜잭션으로 묶음. |
| BomService.requireAcyclic, Bom.kt.findIdsByScopeId/findEdges | scope의 모든 최신 및 RELEASED BOM과 핀된 개정으로 품목 그래프 생성 | usage별 조회 및 고정 경로만 추가로 추적. #43 반영 뒤의 EBOM 규칙 그대로, MBOM은 독립 그래프 + 실제 fallback 경로 확인(아래). |
| BomService.createRevision/lockLatest/applyLines | 최신과 master 잠금, 새 개정은 lineKey를 유지해 행을 복사; 저장은 같은 lineKey 행 수정, 새 행 삽입, 빠진 행 삭제 | MBOM인 경우 같은 source와 매핑도 복사한다. 저장의 `applyLines`는 같은 `lineKey` 행을 제자리에서 고치고, 새 행을 넣고, 빠진 행만 지운다. 빠진 행 때문에 대응(map FK)을 먼저 지워야 하며 한 트랜잭션으로 처리한다. EBOM에는 source·map 쿼리/조립/수정 안 함. |
| BomService.whereUsed, Bom.kt의 findAllInScope, BomWhereUsed.kt의 upstream/step | scope 전체 라인/개정/뷰로 직접→최상위 역조회. 기존 경로는 BomUsage를 응답에 포함하지만 입력 구분 없음. `BomWhereUsed.trace`는 반복문이며 경로와 상한 초과 여부를 돌려준다(#13 반영됨) | 기본 EBOM only(관련 쿼리를 먼저 필터, MBOM이 기존 상한을 쓰지 않게). 명시 MBOM 탐색은 실제 MBOM 궤적만, mixed fallback 경로는 아래. 이 반복문/상한 결과 계약을 유지한다. |
| BomService.tree, toLineViews | 고정 childBomRevisionId를 DFS, 행 조회에 용도 확인 없음; default MAX_BOM_NODES 5000 및 깊이 설정 | direct pinned ID 그대로, 잘못된 교차 용도는 방어적으로 거부(정상 EBOM 결과/순서/누계 그대로). 제조 fallback은 표시를 구분하되 EBOM 하위 쓰기 금지. |
| BomService.diff/diffKinds | 같은 bomId의 두 revision 및 lineKey로 비교, 수량·품목/개정·고정 child·정렬/단위/메모 비교 | 같은 용도·같은 bomId 개정 비교 그대로. #26 원본 EBOM의 다른 발행본 비교는 별도 API로 source map 추가(범용 diff 수학/동작 변경 없음). |
| BomService.put의 existsByChildBomRevisionId | 상위 어디든 고정하면 root revision 변경 차단. 전체 용도 쿼리 | 현재 EBOM draft에 MBOM이 핀하지 못하므로 기존 편집 가능성 유지. RELEASED EBOM은 이미 편집 불가. MBOM child는 어떤 MBOM에서든 핀되면 같은 보호 적용. |
| BomPorts.kt BomReleaseTarget.validate, BomReferenceReader.find, PdmPartBomMembershipGuard, PdmBomOwnedTarget | 유형 BOM만, 참조 개정의 RELEASED 또는 같은 ECO 계획을 확인, 일반 PDM reference의 유형/권한/정확 ID는 유지. 범위 내 모든 소유 BOM 초안·owner 변경 | MBOM 원본/맵과 용도 경계 추가 검증; EBOM 기존 릴리스 규칙은 분리 유지. MBOM도 같은 owner rule과 초안 guard 적용(이는 실제 새 업무의 의도된 영향). ReferenceReader의 표시 정보는 MBOM일 때만 구별. |
| BomPorts.kt PdmPartBomDemoContributor | (rootPartId,usage)로 EBOM만 seed | 자동 MBOM seed 생성 금지, 기존 합성 데모 그대로. |
| BomExport.kt BomExportService.export | get로 정확한 개정 선택→REPEATABLE_READ tree→엑셀, 100단/5000개 상한; 이름에 용도 미표기 | EBOM filename/열/바이트·깊이·보안 헤더 유지. MBOM 파일명에 MBOM 구분, 동일 트리/누계 출력. fallback 용도 구분은 MBOM 표시/메타로만(기존 EBOM 열 변경 금지). |
| pdm/.../shared/PdmReleaseCoordinator.kt, change/EcoService.kt/EcoApprovalSubject.kt/EcoViews.kt, EcrService.kt | PDM object type을 키로 릴리스/설명/권한, 타입+객체 ID 중복 검사 | 별도 MBOM ECO 타입을 만들지 않음. EBOM/MBOM은 각기 master ID라 같은 root도 개별 대상. 기존 ECR 참조와 ECO 승인 흐름 유지; MBOM 입력에만 source/용도 검사. 발행된 MBOM은 게이트 기준선에도 BOM으로 지정할 수 있다. |
| frontend/src/features/pdm/bom/PdmBomBrowser.tsx, BomPartPickerModal.tsx, BomContainer.tsx, frontend/src/api/pdm.ts/listBoms, PdmPartsPage.tsx | EBOM 기본, MBOM 생성 선택 비활성. picker와 where-used가 전체 목록 호출, 일부 query key에 usage 없음 | 목록 기본 EBOM, 명시 filter/source 조회. parent usage에 맞는 picker, MBOM이면 fallback RELEASED 표기. 요청 캐시 key에 usage, 현재 scope/user/bom/revision 포함. |
| frontend/src/features/pdm/change/PdmEcoPage.tsx/PdmEcrPage.tsx | boms 목록에서 선택, 용도 필터 없음 | ECO·ECR 선택 목록은 `usage=ALL`로 부르고 용도를 표시한다(#27). 기존 EBOM 옵션/권한/개정 선택 동일. |
| docs/pdm/CONTRACT.md § BOM, openapi.yaml BOM create/where-used/list, ui-contract.md | BOM-08 400, MBOM 확장 SQL은 미실행 예시 | #24 등 실제 제품 변경과 함께 계약 갱신. 이 조사 PR에서는 기존 API/계약·기준선 파일 수정 안 함. |

### 용도별 동작 표 (핵심 계약)

| 기능 | EBOM | MBOM |
|---|---|---|
| 생성 | 기존 POST, 원본 불필요 | 전용 POST, 동일 root/scope RELEASED EBOM의 정확한 rev 필수 |
| 순환 | EBOM 독립 품목 graph, 기존 순환/상한 | MBOM 품목 graph + 실제 fallback 고정 경로 |
| 역조회 | 기본값, EBOM 경로만 | 명시 MBOM, MBOM 최상위의 실제 경로만(고정 fallback 포함) |
| 트리 | EBOM 고정 개정만 순회 | MBOM 또는 명시적으로 고정된 발행 EBOM 하위, 용도 표시 |
| 비교 | 같은 EBOM 뷰 개정끼리 lineKey diff | 같은 MBOM 개정 diff + 별도 고정 원본 vs 다른 발행 EBOM source-diff |
| 엑셀 | 기존 열·이름·깊이·노드 상한 그대로 | 같은 고정 트리, MBOM 파일명·사용 용도 식별 |
| ECO | 기존 BOM 대상과 발행 검증 | 같은 BOM 대상 종류에 source/map 및 사용경계 검증 추가 |

### 순환과 역조회 세부 규칙

1. **EBOM**: #43 반영 뒤의 EBOM 규칙 그대로의 보수적인 품목 그래프(동일 scope의 EBOM 최신/발행 및 하위 고정 EBOM 개정, 현재 편집 개정의 이전 행만 제외)를 사용. 새 MBOM 뷰/라인/source 행이 있어도 후보/edges/상한에 포함하지 않는다. EBOM에서 MBOM 고정은 400 COMPONENT_MISMATCH로 차단. 기존 BOM-01/04/07/09 유지.
2. **MBOM**: 첫 단계는 MBOM 최신/발행/고정된 과거 MBOM의 품목 그래프 자체의 직·간접 순환 검사(기존 보수적 품목 규칙). 두 번째는 실제 childBomRevisionId만 따라가는 혼합 구조를 검사한다. 직접 수정 대상과 이 개정을 실제로 고정한 활성 상위 MBOM(역방향으로 찾음)에서 순회하고, 동일 경로에서 partId 또는 revisionId 재등장 및 잘못된 usage를 거절한다. EBOM fallback은 해당 RELEASED EBOM과 그 실제 고정 EBOM 하위 개정만 전개하고, 전 범위의 EBOM 품목 그래프를 MBOM에 섞지 않는다. 소스 매핑 관계는 사용 구조 edge가 아니다. 공유 하위 조립품은 경로별 visiting을 풀어 별도 누계를 유지한다. scope 잠금 중 반복문으로 검증하고 같은 개정은 한 번만 계산한다. 순환 검사에는 별도 한도를 두지 않는다. 깊이 100과 노드 5,000은 트리, 역조회, 내보내기에만 적용한다. #24의 생성은 새 개정이라 이를 고정한 상위 MBOM이 없다. 상위 방향 검사는 저장을 연 #25에서 더했다. 고치는 개정을 직접이나 하위를 거쳐 고정한 최신·발행 MBOM의 루트 품목이 저장할 행의 고정 구조 아래에 다시 나오면 거절한다.
3. 예: EBOM A→B(자품목 leaf), MBOM B→A(leaf)는 같은 scope라도 별개 용도라 EBOM 결과/MBOM 판정에 거짓 순환이 없어야 한다. 그러나 MBOM B→A에서 EBOM A의 발행 하위 BOM을 실제 pin하고 그 하위에 B가 있다면 같은 경로 B→A→B이므로 거부한다. MBOM A→B, B→A는 실제 고정 유무와 별개로 기존 보수적 품목 순환 정책을 MBOM 안에서 적용한다.
4. **역조회**: 기존 default EBOM은 all scope 중 EBOM 행만 적재해 #13의 현재 순서·상한 그대로. usage=MBOM은 MBOM 직접 사용 + 해당 대상의 고정 EBOM fallback에서 연결되는 하위 EBOM 행을 포함하되 **최상위 MBOM에 도달하는 경로만** 결과로 생성한다. 먼저 MBOM 개정들에서 실제 pin된 하위 closure와 upstream을 구축하고 그 후보에서 전개해, 무관한 EBOM 행이 결과 또는 상한 카운트에 영향을 주지 않게 한다. EBOM 공유 하위 조립품이 서로 다른 MBOM에 쓰이면 경로 별도. usage=ALL은 두 조회를 구분된 path(최상위 용도 정보)로 합쳐 전체 5,000 전개 상한을 지킨다. 중복 경로는 안정적(deterministic) 키로 중복 제거하되 서로 다른 물리 경로는 유지. 순환 보호 및 상한 초과는 400 OUT_OF_RANGE, field=where-used. #13 helper의 반복문을 재사용하고 테스트에서 실제 가지치기/상한 검증.

## 3. 데이터 계약 (DDL은 후속 #24)

기존 pdm_bom_view의 usage_code는 EBOM/MBOM을 허용하고 (scope_id,root_part_id,usage_code)가 유일하다. PdmBomRevision.id는 core_revision.id와 동일, (bom_revision_id,line_key)는 기존 유일키다. docs/pdm/bom-schema-contract.sql과 docs/pdm/bom-mbom-extension.sql의 현재 제약을 그대로 활용한다.

| 모델 | 필수 키 및 제약 |
|---|---|
| pdm_mbom_source | mbom_revision_id PK + FK pdm_bom_revision, ebom_revision_id FK pdm_bom_revision, UNIQUE(mbom_revision_id,ebom_revision_id) (맵의 복합 FK 목적). 정확히 하나, revision별 불변, MBOM과 source는 다른 ID. |
| pdm_mbom_line_map | PK(mbom_revision_id,mbom_line_key,ebom_line_key), 복합 FK(mbom_revision_id,ebom_revision_id)→source, (mbom_revision_id,mbom_line_key) 및 (ebom_revision_id,ebom_line_key)→pdm_bom_line. 존재하는 같은 revision 행만. 소스별 역조회가 필요한 경우 (mbom_revision_id,ebom_line_key) 보조 인덱스 검토/실측. |

기존 예시 SQL과 기본 열/키 차이 없음. 단 예시는 **같은 scope, 동일 root, 부모 사용 유형/발행 상태/정확한 source를 단독 FK로 보장하지 않는다**; 이 조건은 같은 scope 잠금을 선행한 서비스 검증에서 강제하며 #24 테스트는 실제 서비스 및 직접 제약 양쪽을 확인한다. 기존 PdmBomSchemaContractTest는 별도 H2에 예시 확장을 적용하여 FK와 다대다 구조를 입증할 뿐 RELEASED·scope 같은 업무 규칙을 검증하는 테스트는 아니다. 추가 변경이 필요하면 새로운 migration만, 기존 예시·기준선 승인 없는 수정 없음.

- MBOM 신규 생성: PDM scope root 잠금(기존 PdmAccess.lockForWrite/requireEditor/If-Match) → 원본 master/revision 동일 범위/유형/RELEASED 확인 → 복사할 행으로 「순환과 역조회 세부 규칙」 2번의 MBOM 순환·용도 검사(순환이면 409 `BOM_CYCLE`, 아무것도 저장하지 않음) → 새 MBOM master/core revision(IN_WORK)/PdmBomRevision→copy 행마다 새 lineKey→source/map INSERT→감사→finishWrite. 행 키는 서버 발급, 원본 key와 동일하게 착각하지 않도록 구분. 원본의 pinned childBomRevisionId는 정확히 유지. 중복 root usage는 409 DUPLICATE.
- 동일 MBOM의 반복/개정 생성은 source 및 map을 새 revision으로 복사(동일 MBOM lineKey 계보, 이전 map 불변). 변경할 rootPartRevisionId는 기존 BOM과 같은 rootPart 소속 검증. source 원본 revision은 유지하므로 root 개정이 달라지면 UI에서 명시. 명시적 원본 전환은 별도 요청으로만 처리한다(아래 참조).
- #25에서는 MBOM 저장 시 구조와 map을 **하나의 PUT, scope 잠금·If-Match·owner rule, 단일 트랜잭션**으로 교체한다. 새 행 매핑은 clientLineId(요청 내 유일한 임시 식별자)→서버 생성 lineKey로 응답; 영속 키를 client가 임의 발급하거나 기존 key를 바꾸지 않는다. 기존 MBOM lineKey와 새 행의 임시 ID는 상호 배타. 요청 전체를 먼저 검증 후 삭제될 기존 map을 제거→라인 수정/삭제/생성→새 map INSERT/flush. 삭제 후 삽입·source·감사·버전 모두 롤백. 요청 내 중복 링크 거절, 다른 MBOM/원본 revision의 행 거절. DB FK는 최종 안전망. #24에서 생성만 연 단계에는 map을 깨는 일반 PUT/일반 revision 생성 경로가 있으면 열지 않고 명시적으로 차단한다. #25에서 두 경로를 완성한 뒤 개방.
- 새로운 개정을 만드는 시점에 원본 맵이 유효하면 그대로 복사. 제조 행 삭제 시 그 행의 매핑만 제거하고 소스 미대응으로 다시 표시. 동일 source의 여러 행 연결/한 행을 여러 제조 행으로 분할 자유.
- 제조 전용 의미: 제조 행에 매핑 0건이면 **원본 없음(미대응)** 으로 표시하고 이를 ERP/공정에서 자동 판별했다고 주장하지 않는다. 원본에 매핑되지 않은 설계 행 목록은 별도 표시. 일부러 넣은 품목과 아직 연결하지 않은 행은 구분하지 않는다. 둘 다 '원본 없음'으로 표시하고 저장과 발행을 막지 않는다. 구분용 사유/분류 필드는 두지 않는다(현 SQL 예시에도 없음). 소스 미대응 목록은 발행 검토에 보여 주며 이것도 저장과 발행을 막지 않는다.
- 수량: 기존 PdmQuantity와 decimal(18,6), 양수·단위·정밀도 유지. 혼합 단위 등을 환산하지 않는다. 비교용 합계는 각 연결 성분에서 같은 품목/개정/단위로 확인될 때만 source 행과 MBOM 행을 각각 한 번씩 합산, 간선마다 더하지 않는다. 값이 다르면 검토 문구(필요한 공정 변경 가능)로 경고만 하고 저장과 발행을 막지 않는다. 다대다 간선별 배분 수량/원가/수율은 범위 밖.
- ECO: 기존 대상 유형 BOM, PdmReleaseCoordinator.lock 및 requireValid(변경 전 최신 발행, 변경 후 최신 상태 IN_WORK 또는 IN_REVIEW), BomReleaseTarget.validate(루트/하위 개정 RELEASED 또는 같은 ECO 대상) 사용. MBOM에서만 source 동일 root/scope/RELEASED EBOM, map의 정확한 revision 및 line FK, 사용경계·순환을 상신/최종 승인에서 재검증. MBOM→EBOM fallback은 지정 당시부터 이미 발행된 개정; 향후 EBOM의 새 발행/폐기는 원본의 자동 치환을 하지 않음. 현재 core_revision RELEASED는 불변이라 원본 새 개정은 옛 개정 상태를 바꾸지 않음. 같은 ECO에 EBOM/MBOM 둘을 두는 경우 각 ID와 선행 상태를 그대로 검증. 기존 state/audit/ECN 원자성 및 owner rule 보존. 실패는 RELEASE_BLOCKED 409, 아무것도 발행하지 않음.

### API 계약 (기존 URL prefix /api/v1/pdm/scopes/{scopeId})

| 요청 | 계약 |
|---|---|
| GET /boms?partId=&usage=EBOM|MBOM|ALL | usage 생략 시 EBOM. 기존 목록 형식/정렬을 유지하고 MBOM에만 `source`(ebomBomId, ebomRevisionId, revisionLabel, iteration)의 값을 준다. EBOM은 null이다. scope 읽기 권한 및 없는 part 404 기존대로. 알 수 없는 usage 400. |
| POST /boms | 기존 EBOM create 유지(usage 생략/EBOM), 기존 MBOM 400 유지. MBOM은 별도 POST /boms/mbom (201)로 구분, body sourceBomId, sourceRevisionId, If-Match 필수. source root 및 usage 서버 결정; 미발행/MBOM 원본 400 COMPONENT_NOT_RELEASED 또는 COMPONENT_MISMATCH, 다른 scope/없는 revision 404, 중복 409. |
| GET /boms/{bomId}?revisionId= | 기존 detail에 MBOM일 때만 값이 있는 `source`, `lineMappings`, `unmappedSourceLineKeys`(연결되지 않은 원본 행), `unmappedLineKeys`(원본 없음), `quantityComparisons`를 더한다. 비교 항목은 `{sourceLineKeys, lineKeys, state, sourceTotal, mbomTotal}`이고 `state`는 `EQUAL`, `DIFFERENT`, `NOT_COMPARABLE`이다. 합계는 10진 문자열이며 비교할 수 없으면 null이다. #24 최소 조회 source와 1:1 추적부터, #25 매핑 편집 상태. 권한/없는 개정/최신 대체 금지 유지. |
| PUT /boms/{bomId}/mbom | #25 구조+map 저장. body rootPartRevisionId, lines(기존 필드 + 새 행 clientLineId), mappings [{targetLineKey 또는 clientLineId, sourceLineKey}]. 원본 revision은 서버가 source에서 결정(본문에 담아도 쓰지 않는다). 기존 일반 PUT은 EBOM 전용 동작 유지; MBOM 수정은 이 경로로만. 기존 PdmWriteResponse와 scopeVersion +1. `result`는 `{bom, createdLines}`이고 `bom`은 상세와 같으며 `createdLines`는 `[{clientLineId, lineKey}]`다. 새 행에는 clientLineId가 꼭 있어야 한다. |
| POST /boms/{bomId}/revisions | #25에서 MBOM source/map 함께 복사, 기존 EBOM 응답 유지. |
| GET /ecos, /ecns, /ecrs의 BOM 항목 | `usage`를 추가한다(#24). BOM이 아니면 null이다. 기존 필드는 그대로다. |
| GET /parts/{partId}/where-used?revisionId=&usage= | EBOM 기본, MBOM/ALL 명시. 경로마다 usage, 고정 개정, 기존 상한·정렬·quantity 형식. |
| POST /boms/{mbomId}/source-revisions | 최신 발행 MBOM 소유자가 비교한 이후 발행 EBOM을 명시하여 새 작성 중 개정을 만든다. 제조 루트·행·하위 고정은 유지하며 원본 행 삭제·교체 시 영향받는 대응의 제외를 확인한다. 기존 개정은 바뀌지 않는다. |
| POST /boms/{mbomId}/draft-source-corrections | 선택 기능(기본 꺼짐). 작성 중인 최신 MBOM의 소유자가 새 반복에 나중에 발행된 원본을 고정한다. [별도 문서](mbom-draft-source-correction.md)를 따른다. |
| GET /boms/{mbomId}/source-diff?mbomRevisionId=&targetEbomRevisionId= | #26 읽기 전용; 고정된 source와 **같은 EBOM 뷰의 다른 RELEASED 개정**(생략 시 최신 발행). source 없거나 잘못된 ID 404, 비교 불가능한 visible 개정 400. 최신 발행이 원본과 같으면 NO_NEW_REVISION, 다른 개정인데 diff 0은 NO_CHANGE, 아니면 CHANGES. 기존 diffKinds 재사용 + before/after source lineKey 및 연결 MBOM lineKeys. 새 원본 행은 unmapped, 삭제 행은 기존 연결을 표시. 자동 수정/변경 없음. |
| GET /boms/{bomId}/tree, /diff, /export | 지정한 exact revision에 대한 해당 용도 결과. 읽기/오류/상한 계속 적용. EBOM의 기존 API 형태 그대로, MBOM fallback 용도 표시 및 export 파일명 구분. |

오류 계약: 기존 ErrorCode/ViolationCode를 최대한 사용(400 INVALID_INPUT + REFERENCE_NOT_FOUND/COMPONENT_MISMATCH/COMPONENT_NOT_RELEASED/DUPLICATE_VALUE, 401/403, 404 NOT_FOUND, 409 STALE_VERSION/INVALID_TRANSITION/DUPLICATE/REFERENCE_IN_USE/BOM_CYCLE/RELEASE_BLOCKED). 동일 scope 내 잘못된 매핑 키 또는 다른 MBOM의 라인은 400 일반 오류, 다른 범위의 데이터 존재 공개 없음. 기존 OpenAPI는 후속 동작 PR에서 갱신한다.

## 4. 합성 데이터 워크스루

동일 scope, root R의 EBOM A.1(발행)은 아래 직접 행 세 개를 갖는다. 모든 품목 개정 RELEASED. E1은 하위 발행 EBOM X.1을 고정할 수 있어 3단 구조 보존도 검사한다(수량 합 예시에서는 같은 품목/동일 EA 사용).

| EBOM A.1 행 | 자품목 개정 | 수량/단위 | MBOM 초기 복사 |
|---|---|---|---|
| e1 | X.1 | 9 EA | m1 9 EA (child BOM X.1 유지) |
| e2 | Y.1 | 2 EA | m2 2 EA |
| e3 | Y.1 | 3 EA | m3 3 EA |

MBOM M.1 생성은 source=A.1, e1→m1,e2→m2,e3→m3. 구조 편집:

| 제조 행 | 수량 | 원본 매핑 |
|---|---|---|
| m1 | 3 EA X.1 | e1 |
| m4(신규) | 4 EA X.1 | e1 |
| m5(신규) | 2 EA X.1 | e1 |
| m2(통합 행) | 5 EA Y.1 | e2, e3 |
| m6(제조 전용 Z.1) | 1 EA | 없음 |

기존 m3 제거와 map 삭제는 같은 저장 트랜잭션. 3개→4개의 대응된 행(분할 1→3, 합병 2→1) + 제조 전용 1개, 합계 5개. 연결 성분별 X=9=3+4+2, Y=2+3=5이며 소스 3개 모두 대응, Z는 원본 없음; 품목이나 단위가 달라지면 검토/비교 불가로 처리한다. X.1의 실제 pinned EBOM은 m1/m4/m5에서 명시적으로 유지하거나 같은 조건의 MBOM child로 사람이 교체. 바뀐 scopeVersion으로 저장, 이전 같은 version 재전송 409. ECO 발행 후 M.1과 map은 불변.

뒤에 EBOM A.2 발행: e1 수량 10, e2 Y의 고정 개정 Y.2, e3 삭제, e4 신규 추가. M.1의 source A.1·X/Y 수량·맵·Z는 그대로. Source diff:
- e1 QUANTITY_CHANGED → m1/m4/m5 영향
- e2 REVISION_CHANGED → m2 영향
- e3 REMOVED → m2 영향(원본 e2와 병합했으므로 m2 자동 삭제 금지)
- e4 ADDED → 대응 없음(새 제조 행 자동 추가 금지)
- m6 제조 전용 → 변화 없음.
서로 다른 EBOM 또는 미발행 B를 비교 대상으로 지정하면 거절. A.2가 아직 IN_WORK라 최신 발행 A.1뿐이면 NO_NEW_REVISION. 원본 새 발행은 기존 MBOM 발행을 자동 취소/변경하지 않는다.

## 5. #24~#27 추가 수락 조건

| 이슈 | 추가 수락 조건 |
|---|---|
| #24 | 3단 released EBOM의 직접 행 복사 및 정확 pinned 하위, source 불변, 유효한 동일 root/scope, source FK/map 제약, EBOM default 목록/순환/역조회 상한이 MBOM 존재 전후 같음. EBOM→MBOM 금지와 실제 MBOM→EBOM 순환 검증. 기존 `BOM-08`은 바꾸지 않는다. `docs/pdm/required-cases.json`에 전용 생성의 성공, 잘못된 원본 400/404, 중복 409 사례를 새 ID로 추가한다. 원본 행을 복사하면 MBOM 순환이 생기는 경우 409 `BOM_CYCLE`이고 BOM, 개정, 대응, 감사, 버전이 그대로다. ECO·ECN·ECR 응답의 BOM 항목에 `usage`를 준다. 별도 SQL migration·실제 MySQL8 검증 필요. #25 전에 편집/개정 경로가 map을 잃지 않도록 차단. |
| #25 | 예시 분할/합병/제조 전용, 미대응 source, 다른 revision key 400, map 빈 행 의미, 중복 링크, 삭제 제약 순서, 새 lineKey의 서버 발급, 편집/맵 원자성, owner/If-Match 동시 저장 1건 성공, 반복/개정 복사 및 이전 개정 불변, audit 수량과 before/after map 변경 건수. |
| #26 | A.2의 수량/개정/삭제/추가 영향에 실제 map 대응, source 고정, 무변경 vs 새 개정 없음 구분, 정확 MBOM revision/다른 scope/다른 EBOM/미발행 거절, read-only scopeVersion/감사 불변. 데이터 많은 케이스에서 diff/max bounds. |
| #27 | EBOM 기본 및 기존 picker 결과, MBOM 별도 목록·생성 source 선택·고정 fallback 용도/발행 상태 표시, 원본 없음 및 미대응 표시, 역할/라이프사이클에 맞는 편집, 타 사용자/scope stale 응답 및 409 초안 보존, 키보드 조작. 수량 차이와 원본 없음도 표시하며 저장과 발행 버튼을 막지 않는다. ECO에서 MBOM을 골라 발행하고 EBOM과 구분할 수 있다. E2E: EBOM 발행→MBOM 생성→위 매핑 편집→ECO 발행→새 EBOM 비교. |

기존 DB schema contract의 이름/제약과 모든 EBOM 회귀 사례를 유지하고, 기존 사례는 그대로 두고 MBOM 사례만 추가한다. 검증은 합성 데이터와 일회용 DB만 사용. 공정·작업장·ERP·단위 환산·자동 원본 재설정은 제외한다.

## 6. 조사 검증 기록

- main f44100f(PR #57 머지 전 커밋) 기준, JDK 21에서 이슈가 지정한 PdmBomSchemaContractTest를 별도 H2 인메모리 DB로 실행. XML: tests=3, failures=0, errors=0, skipped=0. Gradle BUILD SUCCESSFUL.
- 위 합성 3→4+1행 워크스루, 원본 revision 불변, 교차 용도 순환/역조회 분리 및 수락 조건을 코드와 계약을 대조해 확인했다.
- 실제 MBOM 제품 구현, MySQL8 동시성/마이그레이션, 화면 및 독립 Opus 검토는 미확인이고 후속 PR에서 검증한다. 본 PR은 문서만 추가한다.
