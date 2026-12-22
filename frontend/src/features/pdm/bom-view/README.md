# PDM BOM View (Wave 2 D)

BOM 트리와 선택 행 상세를 한 화면에서 제공하는 순수 표현 컴포넌트다.
공개 계약은 `../contract/bomView.ts`와 `docs/pdm/ui-contract.md`를 따른다.

## 공개 진입점

```ts
import { BomView } from './bom-view';
```

- `BomView`는 `React.FC<BomViewProps>`로 named export된다.
- 내부 파일(`BomTreePanel.tsx`, `BomDetailPanel.tsx`, `bomTreeModel.ts`, `bomLabels.ts`, `bom-view.css`)을 직접 import하지 않는다.
- API 호출, 라우팅, `useSession`, 공통 훅, 전역 상태를 직접 다루지 않고 `BomViewProps`와 콜백만 사용한다.

## C 컨테이너 연결 방법

C 컨테이너는 테스트 중 주입 가능한 `View` prop의 기본값으로 `BomView`를 연결한다.

```tsx
import React, { useMemo, useState } from 'react';
import { ApiError } from '../../api/client';
import { useScopedMutation, useScopedQuery, useVersionedDraft } from '../../hooks';
import {
  bomPathKey,
  type BomLineEdit,
  type BomPathKey,
  type BomViewProps,
} from './contract/bomView';
import { BomView } from './bom-view';

export interface BomContainerProps {
  currentLogin: string;
  scopeId: string;
  bomId: string;
  revisionId?: string | null;
  View?: React.ComponentType<BomViewProps>;
}

export const BomContainer: React.FC<BomContainerProps> = ({
  currentLogin,
  scopeId,
  bomId,
  revisionId = null,
  View = BomView,
}) => {
  const targetId = `bom:${bomId}:${revisionId ?? 'latest'}`;
  const contextKey = JSON.stringify([currentLogin, scopeId, bomId, revisionId ?? 'latest']);

  const query = useScopedQuery({
    scopeId,
    targetId,
    load: (ctx) => pdmApi.getBomTree(scopeId, bomId, revisionId, ctx),
  });

  const draft = useVersionedDraft({
    scopeId,
    targetId,
    snapshot: query.data
      ? { value: toDraftLines(query.data.item), version: query.data.scopeVersion }
      : undefined,
  });

  const save = useScopedMutation({
    scopeId,
    targetId,
    send: (lines, version, ctx) => pdmApi.putBom(scopeId, bomId, lines, version, ctx),
    onLateScopeChange: () => void query.reload(),
  });

  const [selected, setSelected] = useState<{ contextKey: string; key: BomPathKey } | null>(null);
  const selectedKey = selected?.contextKey === contextKey ? selected.key : null;

  const isStale = save.error instanceof ApiError && save.error.isStaleVersion;
  const rows = useMemo(() => buildPreorderRows(query.data, draft.value), [query.data, draft.value]);

  const handleSave = async () => {
    const submitted = draft.submission();
    if (!submitted) return;
    const outcome = await save.run(submitted.value, submitted.baseVersion);
    if (outcome.kind === 'applied') {
      draft.markSaved(submitted, {
        value: toDraftLines(outcome.result.result),
        version: outcome.result.scopeVersion,
      });
      await query.reload();
    } else if (outcome.kind === 'failed' && outcome.error instanceof ApiError && outcome.error.isStaleVersion) {
      await query.reload();
    }
  };

  return (
    <View
      contextKey={contextKey}
      load={toLoadState(query, draft.value !== null)}
      root={toRoot(query.data)}
      rows={rows}
      selectedKey={selectedKey}
      permission={toPermission(query.data)}
      draft={
        draft.baseVersion === null
          ? null
          : {
              dirty: draft.dirty,
              baseVersion: draft.baseVersion,
              saving: save.pending,
              saveError: isStale ? null : toViewError(save.error),
              conflict: isStale
                ? { kind: 'save-rejected', remoteVersion: draft.remote?.version ?? null }
                : draft.remote
                  ? { kind: 'remote-changed', remoteVersion: draft.remote.version }
                  : null,
              fieldErrors: collectFieldErrors(save.error, draft.value),
            }
      }
      onSelect={(pathKey) => setSelected({ contextKey, key: pathKey })}
      onEditLine={(lineKey, edit: BomLineEdit) => draft.edit((lines) => applyRawEdit(lines, lineKey, edit))}
      onAddLine={() => openPartPicker()}
      onReplaceComponent={(lineKey) => openPartPicker(lineKey)}
      onRemoveLine={(lineKey) => draft.edit((lines) => removeLine(lines, lineKey))}
      onSave={() => void handleSave()}
      onDiscard={() => {
        if (confirmDiscard()) {
          draft.discard();
          save.clearError();
        }
      }}
      onRebase={() => {
        draft.rebase();
        save.clearError();
      }}
      onReload={() => void query.reload()}
      onOpenPart={(partId, partRevisionId) => navigateToPart(partId, partRevisionId)}
    />
  );
};
```

## 계약 핵심 포인트

1. **경로별 선택 키**: `BomTreeNode.path`를 `bomPathKey(path)`로 변환해 `row.pathKey`와 `row.parentKey`에 전달한다. 동일 부품·동일 `lineKey`가 여러 경로에 반복돼도 `pathKey`로 구분한다.
2. **입력 원문 전달**: `onEditLine(lineKey, edit)`는 `quantity`, `unit`, `sortNo`, `note`를 입력 원문 문자열 그대로 전달한다. `BomView`는 수량을 숫자로 변환하거나 반올림하지 않는다.
3. **충돌과 저장 오류 분리**: 409 `STALE_VERSION`은 `draft.conflict`로만 전달하고 `draft.saveError`에는 넣지 않는다. `remoteVersion === null`이면 `onReload`만 노출한다.
4. **내부 상태 초기화**: 사용자·범위·BOM·개정이 바뀔 때마다 `contextKey`를 바꾸면 `BomView`가 펼침·포커스·라이브 안내 상태를 동일 렌더에서 초기화한다.
5. **접근성·반응형**: 트리는 단일 Tab 진입 + 방향키 이동/펼침/접기 + Enter 선택을 지원하며, 입력 안의 방향키는 가로채지 않는다. 960px 미만(390px 포함)에서는 상세 패널이 트리 아래에 배치된다.
