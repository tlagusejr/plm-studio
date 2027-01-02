# PDM 화면 계약 (C·D)

C는 데이터·상태·명령을, D는 표시와 키보드 조작을 맡는다. 두 담당은 아래 타입만 공유하고 서로의 파일을 고치지 않는다. 실제 D를 연결하고 E2E를 실행하는 일은 통합 단계에서 C가 한다.

| | 경로 | 소유 |
|---|---|---|
| 공통 훅 | `frontend/src/hooks` | Wave 1 |
| BOM 표시 타입 | `frontend/src/features/pdm/contract/bomView.ts` | Wave 1 |
| BOM 표시 컴포넌트 | `frontend/src/features/pdm/bom-view/index.ts` → `export const BomView: React.FC<BomViewProps>` | D |
| BOM 컨테이너와 나머지 화면 | `frontend/src/features/pdm/` 아래 나머지 | C |

```ts
import { useScopedQuery, useScopedMutation, useVersionedDraft } from '../../hooks';
import { bomPathKey, type BomViewProps } from './contract/bomView';
import { BomView } from './bom-view';          // C는 이 경로만 쓴다. 내부 파일을 직접 가져오지 않는다
```

`bom-view/`는 통합 전까지 C의 브랜치에 없다. C는 운영 코드에 임시 컴포넌트를 두지 않는다. 컨테이너는 `View: React.ComponentType<BomViewProps>`를 prop으로 받게 만들어 테스트에서 테스트 전용 컴포넌트를 넘기고, 실제 `BomView`를 넘기는 한 줄은 통합 때 추가한다.

## 1. 공통 훅

세 훅 모두 `scopeId`와 `targetId`를 받는다. 로그인 사용자까지 합친 값이 바뀌면 다른 대상으로 보고, **같은 렌더에서** 이전 데이터·초안·오류를 버린다. 검색어·고정 개정처럼 결과를 바꾸는 값은 모두 `targetId`에 넣는다. 예: `bom:${bomId}:${revisionId ?? 'latest'}`

| 훅 | 하는 일 | 돌려주는 값 |
|---|---|---|
| `useScopedQuery` | 마지막 요청의 응답만 반영하고 늦은 응답은 버린다. 재조회가 실패해도 받은 데이터는 유지한다 | `data`, `error`, `status`(`idle·loading·refreshing·ready·error`), `reload` |
| `useScopedMutation` | 받은 기준 버전으로 한 번만 보낸다. 자동 재시도하지 않는다 | `run`, `pending`, `error`, `clearError` |
| `useVersionedDraft` | 초안과 편집 시작 버전을 함께 보존한다 | `value`, `baseVersion`, `dirty`, `remote`, `edit`, `submission`, `markSaved`, `discard`, `rebase` |

`run`의 결과

| kind | 뜻 | 화면이 할 일 |
|---|---|---|
| `applied` | 같은 대상에서 성공 | `markSaved` 후 재조회 |
| `failed` | 같은 대상에서 실패 | 오류 표시. 초안은 그대로 둔다 |
| `discarded` | 그사이 사용자·범위·대상을 떠남(되돌아온 경우 포함) | 아무것도 하지 않는다 |
| `busy` | 앞선 쓰기가 진행 중 | 아무것도 하지 않는다 |

대상을 떠났다가 **같은 대상으로 되돌아와도** 새 방문으로 본다. 이전 방문의 저장 결과는 `discarded`가 되고 `markSaved`도 무시되므로 새 초안과 기준 버전이 그대로 남는다. `pending`과 `error`도 이어지지 않는다.

대상을 떠난 뒤 이전 쓰기가 성공했고 지금 같은 범위를 보고 있으면 `onLateScopeChange`가 불린다. 범위 버전이 올랐으므로 여기서 현재 화면을 재조회한다. 편집 중이면 최신본은 `remote`로만 들어온다. `PdmOwnerChange`와 `PdmRecoveryAction`에도 같은 이름으로 넘긴다. 다음 대상을 불러오느라 이 부품이 사라진 뒤에 답이 와도 불린다.

읽기가 실패하면 `ErrorBanner`에 `onRetry`로 `reload`를 넘긴다. 일시적인 실패(응답 없음, 408, 429, 5xx)에만 다시 시도 단추가 나오고, 판단은 `isTemporaryFailure` 한 곳에 있다. 다시 읽는 동안에도 단추와 초점이 남도록 `loading`일 때도 `ErrorBanner`를 같은 자리에 그린다. `onReload`는 버전 충돌의 다시 불러오기에만 쓴다.

"없습니다"라는 안내는 읽기에 성공한 뒤(`data`가 null이 아닐 때)에만 보인다. 처음 읽기에 실패하면 불러오지 못했다고 알린다. 다시 읽기에 실패하면 앞서 읽은 내용을 남기고 최신이 아닐 수 있다고 알린다. 저장은 됐고 뒤이은 읽기만 실패했으면 `useSavedUnread`로 구분해 저장했다는 말을 먼저 한다.

이 안내와 오류는 `PdmReadError`로 함께 그린다. 변경 화면, 범위 머리글, 게이트의 PDM 대상은 `common/PdmReadError`와 `common/useSavedUnread`를 쓰고, 품목·문서·BOM 화면은 `parts/PdmReadError`에 있는 것을 쓴다. 문구와 언어 처리, 저장 여부를 판단하는 방법이 달라 서로 바꿔 쓸 수 없다. `common/PdmReadError`를 쓰는 창과 고르기에서 나중의 읽기가 거절되면(401, 403) `common/useHideDenied`로 이전 내용을 감추고, 다시 읽기에 성공해야 보인다.

편집 중에는 재조회·409·저장 실패가 초안이나 기준 버전을 바꾸지 않는다. 바꾸는 것은 `markSaved`, `discard`, `rebase`뿐이다. `rebase` 뒤에 저장하면 최신본을 덮어쓰므로 사용자가 최신 내용을 본 뒤 고르게 한다.

### 연결 예시

`frontend/tests/hooks/bomViewContract.test.tsx`가 같은 연결을 실행해 확인한다.

```tsx
const target = { scopeId, targetId: `bom:${bomId}:latest` };
const query = useScopedQuery({ ...target, load: (ctx) => pdmApi.getBom(scopeId, bomId, ctx) });
const draft = useVersionedDraft<BomLineInput[]>({
  ...target,
  snapshot: query.data && { value: toInputs(query.data.item), version: query.data.scopeVersion },
});
const save = useScopedMutation({
  ...target,
  send: (lines: BomLineInput[], version, ctx) => pdmApi.putBom(scopeId, bomId, lines, version, ctx),   // version을 If-Match로 보낸다
  onLateScopeChange: () => void query.reload(),
});

const onSave = async () => {
  const submitted = draft.submission();
  if (!submitted) return;
  const outcome = await save.run(submitted.value, submitted.baseVersion);
  if (outcome.kind === 'applied') {
    draft.markSaved(submitted, { value: toInputs(outcome.result.result), version: outcome.result.scopeVersion });
    await query.reload();
  } else if (outcome.kind === 'failed' && outcome.error instanceof ApiError && outcome.error.isStaleVersion) {
    await query.reload();                       // 최신본은 draft.remote로 들어오고 초안은 남는다
  }
};
```

## 2. BomView

props의 전체 타입과 설명은 `contract/bomView.ts`에 있다. D는 `fetch`, 라우터, `useSession`, 전역 상태를 쓰지 않는다.

### 선택 키

같은 품목이나 공유 하위 조립품이 여러 번 나와도 행마다 `pathKey`가 다르다. `partId`나 `lineKey`를 선택 키나 React key로 쓰지 않는다.

```ts
bomPathKey([])                       // "/"            루트 품목(BOM_ROOT_KEY)
bomPathKey(['k1'])                   // "/k1"          직접 하위
bomPathKey(['k1', 'bolt'])           // "/k1/bolt"     k1 아래의 볼트
bomPathKey(['k2', 'bolt'])           // "/k2/bolt"     k2 아래의 같은 볼트. 다른 행이다
```

- C는 API `BomTreeNode.path`를 그대로 넘겨 키를 만든다. 저장하지 않은 새 행은 겹치지 않는 임시 `lineKey`를 쓰고, 저장 요청에서는 `lineKey: null`로 보낸다. 서버가 새 키를 발급하면 C가 선택을 새 키로 옮긴다.
- 선택은 C가 가진다. `selectedKey`가 `rows`에 없으면 D는 선택 없음으로 표시하고 스스로 `onSelect`를 부르지 않는다. 접힌 행이 선택되면 D가 조상을 펼친다.
- 펼침·포커스는 D의 내부 상태이며 `contextKey`가 바뀌면 초기화한다. C는 `contextKey`에 사용자·범위·BOM·개정을 모두 넣는다.

### 상태별 표시

| 상태 | props | D의 표시 |
|---|---|---|
| 첫 조회 | `load.kind='loading'` | 로딩. 이전 행을 남기지 않는다 |
| 첫 조회 실패 | `load.kind='error'` | 메시지, traceId, 다시 조회(`onReload`) |
| 재조회 중·실패 | `load.kind='ready'`, `refreshing`, `refreshError` | 행과 초안을 유지하고 상태만 알린다 |
| 빈 BOM | `ready`이고 `rows`가 빈 배열 | 빈 상태. 편집할 수 있으면 `onAddLine` |
| 읽기 전용 | `permission.mode='readonly'` | 이유 문구. 입력과 편집 명령을 내지 않는다 |
| 편집 불가 행 | `row.editable=false` | 값만 표시한다. 하위 BOM의 행은 그 BOM에서 고친다 |
| 수정됨 | `draft.dirty`, `row.change` | 저장·버리기 명령과 행의 변경 표시 |
| 저장 중 | `draft.saving` | 수량·단위·순번·비고 입력과 초안은 유지하고, 초안을 저장하거나 행 구성을 바꾸는 명령은 응답이 올 때까지 비활성화한다. 아래 '저장 응답 대기' 참고 |
| 저장 실패 | `draft.saveError`, `draft.fieldErrors` | 요약과 해당 입력의 오류. 초안은 그대로다 |
| 충돌 | `draft.conflict` | 최신 버전이 있음을 알리고 `onRebase`, `onDiscard`를 고르게 한다. `remoteVersion`이 null이면 `onReload`만 낸다 |

충돌은 `saveError`와 겹치지 않는다. 409 `STALE_VERSION`은 `conflict`로만 온다. `dirty`가 아니거나 `saving`이거나 `conflict`가 있으면 저장 명령을 막는다. 색만으로 상태를 구분하지 않는다.

### 저장 응답 대기

이 규칙은 **BomView에만** 적용한다. 1절의 공통 훅과 다른 화면의 명령·입력을 제한하지 않는다.

`draft.saving`이 true인 동안

- **유지:** 편집 가능한 선택 행의 수량·단위·순번·비고 입력은 계속 활성이고 `onEditLine`을 보낸다. 행 선택과 펼침·접기도 그대로다.
- **비활성:** 저장, 행 추가(빈 BOM의 추가 포함), 자품목 교체, 행 삭제, 변경 버리기. 충돌 표시가 함께 있으면 그 안의 `onRebase`·`onDiscard`·`onReload` 명령도 비활성이다.

응답이 오면 성공·실패와 관계없이 `saving`이 풀리고, 각 명령은 그때의 권한·선택·상태로 다시 판단한다.

| 명령 | 활성 조건 |
|---|---|
| 행 추가 | 편집 권한 |
| 자품목 교체, 행 삭제 | 편집 권한, 선택 행이 `editable` |
| 저장 | 편집 권한, `dirty`, `conflict` 없음 |
| 변경 버리기 | 편집 권한, `dirty`. 충돌이면 충돌 표시 안의 명령으로 고른다 |

대기 중 입력한 내용은 후속 편집이다. C는 저장이 성공해도 이를 지우지 않고 `dirty`로 남기며, 저장한 새 행에는 서버가 발급한 `lineKey`를 반영해 다음 저장이 같은 행을 갱신하게 한다. 저장이 실패하거나 충돌해도 초안을 유지한다. 명령 비활성화는 D의 표시 규칙이며 C의 이 보존 처리와 그 회귀 테스트를 대신하지 않는다.

### 콜백 예시

```tsx
<BomView
  contextKey={JSON.stringify([currentLogin, scopeId, bomId, revisionId])}
  load={load}
  root={root}
  rows={rows}
  selectedKey={selectedKey}
  permission={canEdit ? { mode: 'edit' } : { mode: 'readonly', reason: 'NOT_OWNER' }}
  draft={draftState}
  onSelect={setSelectedKey}
  onEditLine={(lineKey, edit) => draft.edit((lines) => applyEdit(lines, lineKey, edit))}
  onAddLine={openPartPicker}
  onReplaceComponent={(lineKey) => openPartPicker(lineKey)}
  onRemoveLine={(lineKey) => draft.edit((lines) => removeLine(lines, lineKey))}
  onSave={() => void onSave()}
  onDiscard={() => { if (confirmDiscard()) { draft.discard(); save.clearError(); } }}
  onRebase={() => { draft.rebase(); save.clearError(); }}
  onReload={() => void query.reload()}
  onOpenPart={(partId, revisionId) => navigate(partPath(partId, revisionId))}
/>
```

`onEditLine`은 바뀐 필드의 입력 원문만 보낸다. 변환과 검증은 C가 하고 결과를 `fieldErrors[lineKey]`로 돌려준다. D는 수량을 숫자로 바꾸거나 반올림하지 않는다.

### 접근성과 테스트

- 트리 행은 한 번의 Tab으로 들어가고 방향키로 이동·펼침·접기를 한다. Enter나 클릭으로 선택한다. 입력 안의 방향키는 가로채지 않는다.
- 상태 문구는 live region으로 알리고, 좁은 화면(390px)에서는 상세를 트리 아래에 둔다.
- D의 테스트는 `bom-view/` 안의 `*.test.tsx`에 두며 `npm.cmd run test:run`에 자동으로 포함된다. 이름에 `VIEW-01`~`VIEW-07`을 넣는다. C의 테스트는 `UI-01`~`UI-05`, E2E는 `E2E-01`~`E2E-05`를 쓴다([required-cases.json](required-cases.json)).

## ECN 발행 이력

ECN 상세에서 MBOM 대상의 이전·발행 개정과 각 개정이 고정한 원본 EBOM을 표시한다. 각 링크는 해당 범위의 BOM과 개정 ID를 모두 지정한다. 발행 대상 이름은 이전 이름으로 쓰지 않는다. 두 원본 개정 ID가 확인될 때만 변경 여부를 표시한다. 최초 발행과 이력 확인 불가는 구분한다. 사용자·범위·ECN 전환 및 재조회 중이거나 실패한 경우 이전 이력을 숨긴다. 다만 ECN 목록만 일시적으로 실패하면 따로 권한을 확인한 상세와 이력은 계속 보여 주고, 목록이 비었다고 표시하지 않는다. 401·403은 화면 전체를 지운다.

## BOM 상세와 구조의 일치

"최신"도 상세가 실제로 준 개정 ID로 트리를 조회한다. 범위 버전, BOM, 개정, 루트와 직속 행(행 키·부품·하위 BOM·수량·단위)이 모두 같을 때만 합친다. 다르면 상세부터 한 번만 다시 조회하고, 그래도 다르면 행과 누계를 만들지 않고 다시 조회를 안내한다. 이미 보던 내용과 초안은 남기되 일치할 때까지 저장·개정·원본 변경을 막는다. 깊이 제한으로 트리가 거절되면 비교할 트리가 없으므로 상세의 직속 행만 보여 준다.

개정 선택은 이력이 조회 중이거나 실패하거나 일부만 와도 주소의 개정 ID를 유지한다. 사용자가 고를 때만 "최신"으로 바꾼다.

## 파일 없는 문서와 정리 작업

- ECO 대상 고르기, 초안 목록, 읽기 전용 표, 상신 당시 영향, ECN 대상 표는 `fileAttached === false`인 문서에만 "파일 없음"을 아이콘과 글자로 표시한다. null이나 없는 값은 없다고 단정하지 않는다.
- 체크아웃 풀기와 ECO 취소는 범위의 `policies`가 켜져 있을 때만 보인다. 사유와 대상 번호를 직접 입력해야 보낼 수 있고, 창을 연 뒤 대상이 바뀌면 다시 열게 한다. 누르고 있는 Enter로는 보내지 않고, 거절되면 `onRejected`가 끝난 뒤 오류로 초점을 옮긴다. ECO를 취소하면 상세 위에 취소했다고 알리고, 그 뒤의 읽기가 실패하면 최신 상태를 불러오지 못했다는 말을 덧붙인다.

## 3. C가 맡는 API 타입

`frontend/src/api/types.ts`에 새 오류·위반 코드를 추가한다. 목록은 [CONTRACT.md](CONTRACT.md) 2절에 있다. 공통 결재함 화면은 `subjectRef.module`이 `PDM`이면 `projectId`를 scopeId로 다루고 ECO 상세로 연결한다.
