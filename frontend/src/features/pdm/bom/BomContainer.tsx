import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { History, RefreshCw } from 'lucide-react';
import { ApiError } from '../../../api/client';
import { BOM_DIFF_KIND_LABELS, LIFECYCLE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomDetail,
  BomDiff,
  BomRevisionCreate,
  BomSummary,
  PdmItemResponse,
  PdmItemsResponse,
  PdmRevisionView,
  PdmScope,
  PdmWriteResponse,
  RevisionChange,
} from '../../../api/types';
import {
  bomPathKey,
  type BomDraftState,
  type BomEditableField,
  type BomLineEdit,
  type BomLoadState,
  type BomPathKey,
  type BomPermission,
  type BomViewCallbacks,
  type BomViewProps,
  type BomViewRoot,
  type BomViewRow,
} from '../contract/bomView';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedMutation, useScopedQuery, useVersionedDraft } from '../../../hooks';
import {
  asApiError,
  formatPdmRevisionLabel,
  isStaleVersion,
  toDisplayError,
  toViewError,
  validateNote,
  validateQuantity,
  validateSortNo,
  validateUnit,
} from '../common/pdmHelpers';
import { pdmPermissions } from '../common/usePdmScope';
import {
  buildBomRows,
  hasFieldErrors,
  mapTempLineKeys,
  mapViolationsToFieldErrors,
  remapDraftLineKeys,
  remapSelectedKey,
  toBomPut,
  toDraftValue,
  validateDraft,
  type BomDraftLine,
  type BomDraftValue,
  type BomFieldErrorMap,
  type BomFieldErrors,
  type BomLoadData,
  type BomSaveInput,
} from './bomDraft';

export interface BomContainerProps {
  scoped: PdmScope;
  bomId: string;
  revisionId: string | null;
  View: React.ComponentType<BomViewProps>;
  onSelectRevision: (revisionId: string | null) => void;
  onListChanged: () => void;
  onOpenPart: (partId: string, partRevisionId: string) => void;
}

function revisionTone(state: PdmRevisionView['state']): BadgeTone {
  switch (state) {
    case 'IN_WORK':
      return 'info';
    case 'IN_REVIEW':
      return 'warning';
    case 'RELEASED':
      return 'success';
    case 'REJECTED':
      return 'error';
    case 'OBSOLETE':
      return 'neutral';
  }
}

export const BomContainer: React.FC<BomContainerProps> = ({
  scoped,
  bomId,
  revisionId,
  View,
  onSelectRevision,
  onListChanged,
  onOpenPart,
}) => {
  const { currentUser, currentLogin, sessionEpoch } = useSession();
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const targetId = `bom:${bomId}:${revisionId ?? 'latest'}`;
  const contextKey = JSON.stringify([currentLogin, scoped.id, bomId, revisionId]);

  const [selection, setSelection] = useState<{ contextKey: string; key: BomPathKey } | null>(null);
  const [picker, setPicker] = useState<{ mode: 'add' | 'replace'; lineKey?: string } | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [revisionModal, setRevisionModal] = useState<RevisionChange | null>(null);
  const [revisionNote, setRevisionNote] = useState('');
  const [serverFieldErrors, setServerFieldErrors] = useState<BomFieldErrorMap>({});
  const [clientSaveError, setClientSaveError] = useState<string | null>(null);
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');
  const [diffTarget, setDiffTarget] = useState<{ from: string; to: string } | null>(null);
  const [diffValidation, setDiffValidation] = useState<string | null>(null);
  const tempSeqRef = useRef(1);
  /** 마지막으로 보낸 저장의 If-Match 버전. */
  const sentBaseRef = useRef<number | null>(null);

  const dataQuery = useScopedQuery<BomLoadData>({
    scopeId: scoped.id,
    targetId,
    load: async (ctx) => {
      const detailRes = await pdmApi.getBom(scoped.id, bomId, revisionId, ctx);
      const [treeRes, partRes] = await Promise.all([
        pdmApi.getBomTree(scoped.id, bomId, revisionId, ctx),
        pdmApi.getPart(scoped.id, detailRes.item.rootPartId, detailRes.item.rootPartRevisionId, ctx),
      ]);
      return {
        detail: detailRes.item,
        detailScopeVersion: detailRes.scopeVersion,
        tree: treeRes.item,
        rootPart: partRes.item,
      };
    },
  });
  const revisionsQuery = useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scoped.id,
    targetId: `bom-revisions:${bomId}`,
    load: (ctx) => pdmApi.listBomRevisions(scoped.id, bomId, ctx),
  });

  useEffect(() => {
    setPicker(null);
    setDiscardOpen(false);
    setRevisionModal(null);
    setRevisionNote('');
    setServerFieldErrors({});
    setClientSaveError(null);
    setDiffFrom('');
    setDiffTo('');
    setDiffTarget(null);
    setDiffValidation(null);
  }, [contextKey, sessionEpoch]);

  const data = dataQuery.data;
  const detail = data?.detail ?? null;
  const rootPart = data?.rootPart ?? null;

  const permission: BomPermission = !permissions.canEdit
    ? { mode: 'readonly', reason: 'ROLE' }
    : detail && !permissions.isOwner(detail.ownerId)
      ? { mode: 'readonly', reason: 'NOT_OWNER' }
      : detail && detail.revision.revisionId !== detail.latestRevisionId
        ? { mode: 'readonly', reason: 'NOT_LATEST' }
        : detail && detail.revision.state !== 'IN_WORK'
          ? { mode: 'readonly', reason: detail.revision.state === 'RELEASED' ? 'RELEASED' : 'IN_REVIEW' }
          : { mode: 'edit' };

  const snapshot = data ? { value: toDraftValue(data.detail), version: data.detailScopeVersion } : null;
  const draft = useVersionedDraft<BomDraftValue>({ scopeId: scoped.id, targetId, snapshot });
  const save = useScopedMutation<BomSaveInput, PdmWriteResponse<BomDetail>>({
    scopeId: scoped.id,
    targetId,
    send: (input, version, ctx) => {
      sentBaseRef.current = version;
      return pdmApi.putBom(scoped.id, bomId, input, version, ctx);
    },
    onLateScopeChange: () => {
      void dataQuery.reload();
      void revisionsQuery.reload();
      onListChanged();
    },
  });
  const revisionMutation = useScopedMutation<BomRevisionCreate, PdmWriteResponse<BomDetail>>({
    scopeId: scoped.id,
    targetId: `bom-revision:${bomId}`,
    send: (payload, version, ctx) => pdmApi.createBomRevision(scoped.id, bomId, payload, version, ctx),
  });

  const clientFieldErrors = useMemo(() => validateDraft(draft.value), [draft.value]);
  const fieldErrors = useMemo(() => {
    const result: Record<string, BomFieldErrors> = {};
    for (const [key, value] of Object.entries(clientFieldErrors)) result[key] = { ...value };
    for (const [key, value] of Object.entries(serverFieldErrors)) {
      result[key] = { ...(result[key] ?? {}), ...value };
    }
    return result;
  }, [clientFieldErrors, serverFieldErrors]);

  const stale = isStaleVersion(save.error);
  useEffect(() => {
    // 저장 중 되돌려 초안이 깨끗해지면 재조회한 최신본이 바로 기준이 된다. 거절된 버전보다 기준이 새로우면
    // 고를 충돌이 없으므로 이전 409를 지운다. 초안이 남은 실제 충돌은 기준이 그대로라 여기서 풀리지 않는다.
    if (stale && sentBaseRef.current !== null && draft.baseVersion !== null && draft.baseVersion > sentBaseRef.current) {
      save.clearError();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stale, draft.baseVersion]);
  const conflict: BomDraftState['conflict'] = stale
    ? { kind: 'save-rejected', remoteVersion: draft.remote?.version ?? null }
    : draft.remote
      ? { kind: 'remote-changed', remoteVersion: draft.remote.version }
      : null;
  const saveError = conflict
    ? null
    : clientSaveError
      ? { message: clientSaveError, traceId: null }
      : save.error
        ? toViewError(save.error)
        : null;

  const rows: BomViewRow[] = data && draft.value ? buildBomRows(draft.value, data.detail, data.tree, permission) : [];
  const selectedKey: BomPathKey | null =
    selection && selection.contextKey === contextKey && rows.some((row) => row.pathKey === selection.key)
      ? selection.key
      : null;

  const root: BomViewRoot | null =
    data && detail && rootPart
      ? {
          partId: detail.rootPartId,
          partRevisionId: detail.rootPartRevisionId,
          number: detail.rootPartNumber,
          name: detail.rootPartName,
          partRevision: formatPdmRevisionLabel(rootPart.revision.revisionLabel, rootPart.revision.iteration),
          bomRevision: formatPdmRevisionLabel(detail.revision.revisionLabel, detail.revision.iteration),
          state: detail.revision.state,
        }
      : null;

  const load: BomLoadState = data
    ? {
        kind: 'ready',
        refreshing: dataQuery.status === 'refreshing',
        refreshError: dataQuery.error ? toViewError(dataQuery.error) : null,
      }
    : dataQuery.status === 'error'
      ? { kind: 'error', error: toViewError(dataQuery.error) }
      : { kind: 'loading' };

  const draftState: BomDraftState | null =
    permission.mode === 'edit' && draft.baseVersion !== null
      ? {
          dirty: draft.dirty,
          baseVersion: draft.baseVersion,
          saving: save.pending,
          saveError,
          conflict,
          fieldErrors,
        }
      : null;

  const createTempKey = (): string => {
    let key = `tmp-${tempSeqRef.current++}`;
    while (draft.value?.lines.some((line) => line.lineKey === key)) {
      key = `tmp-${tempSeqRef.current++}`;
    }
    return key;
  };

  const onSave = async () => {
    setClientSaveError(null);
    if (!draft.value) return;
    const errors = validateDraft(draft.value);
    if (hasFieldErrors(errors)) {
      setClientSaveError('입력 오류를 수정한 뒤 다시 저장하세요.');
      return;
    }
    const submitted = draft.submission();
    if (!submitted) return;
    const input: BomSaveInput = toBomPut(submitted.value);
    const outcome = await save.run(input, submitted.baseVersion);
    if (outcome.kind === 'applied') {
      const resultDetail = outcome.result.result;
      const map = mapTempLineKeys(submitted.value.lines, resultDetail.lines);
      setSelection((prev) => {
        if (!prev || prev.contextKey !== contextKey) return prev;
        const nextKey = remapSelectedKey(prev.key, map);
        return nextKey ? { contextKey: prev.contextKey, key: nextKey } : prev;
      });
      // 저장 중 열어 둔 교체 창도 같은 행을 계속 가리키게 한다.
      setPicker((prev) => {
        const nextKey = prev?.lineKey ? map.get(prev.lineKey) : undefined;
        return prev && nextKey ? { ...prev, lineKey: nextKey } : prev;
      });
      draft.markSaved(submitted, {
        value: toDraftValue(resultDetail),
        version: outcome.result.scopeVersion,
      });
      const currentAfterSave = draft.submission();
      if (
        currentAfterSave &&
        currentAfterSave.key === submitted.key &&
        currentAfterSave.value.lines.some((line) => line.temp && map.has(line.lineKey))
      ) {
        // 저장 중 편집된 새 행은 현재 초안에 서버 키와 temp=false를 반영해 다음 저장이 같은 영속 행을 갱신하게 한다.
        draft.edit((current) => ({ ...current, lines: remapDraftLineKeys(current.lines, map) }));
      }
      setServerFieldErrors({});
      await dataQuery.reload();
      await revisionsQuery.reload();
      onListChanged();
    } else if (outcome.kind === 'failed') {
      const apiError = asApiError(outcome.error);
      setServerFieldErrors(mapViolationsToFieldErrors(apiError?.violations, submitted.value.lines));
      if (apiError?.isStaleVersion) {
        await dataQuery.reload();
      }
    }
  };

  const onEditLine = (lineKey: string, edit: BomLineEdit) => {
    if (permission.mode !== 'edit') return;
    setClientSaveError(null);
    draft.edit((current) => ({
      ...current,
      lines: current.lines.map((line) => {
        if (line.lineKey !== lineKey) return line;
        const next = { ...line };
        for (const field of ['quantity', 'unit', 'note', 'sortNo'] as BomEditableField[]) {
          const value = edit[field];
          if (value !== undefined) next[field] = value;
        }
        return next;
      }),
    }));
  };

  const onRemoveLine = (lineKey: string) => {
    if (permission.mode !== 'edit') return;
    setClientSaveError(null);
    draft.edit((current) => ({ ...current, lines: current.lines.filter((line) => line.lineKey !== lineKey) }));
    setSelection((prev) => {
      if (!prev || prev.contextKey !== contextKey) return prev;
      const directPath = bomPathKey([lineKey]);
      if (prev.key === directPath || prev.key.startsWith(`${directPath}/`)) return null;
      return prev;
    });
    setServerFieldErrors((prev) => {
      if (!(lineKey in prev)) return prev;
      const next = { ...prev };
      delete next[lineKey];
      return next;
    });
  };

  const applyPicker = (choice: BomDraftLine) => {
    if (permission.mode !== 'edit') {
      setPicker(null);
      return;
    }
    setClientSaveError(null);
    if (picker?.mode === 'replace' && picker.lineKey) {
      const target = picker.lineKey;
      draft.edit((current) => ({
        ...current,
        lines: current.lines.map((line) =>
          line.lineKey === target
            ? {
                ...line,
                ...choice,
                lineKey: line.lineKey,
                temp: line.temp,
              }
            : line,
        ),
      }));
    } else {
      const key = createTempKey();
      draft.edit((current) => ({
        ...current,
        lines: [...current.lines, { ...choice, lineKey: key, temp: true }],
      }));
      setSelection({ contextKey, key: bomPathKey([key]) });
    }
    setPicker(null);
  };

  const initialLineForPicker =
    picker?.mode === 'replace' && picker.lineKey
      ? draft.value?.lines.find((line) => line.lineKey === picker.lineKey)
      : undefined;
  const defaultSortNo = (() => {
    if (!draft.value || draft.value.lines.length === 0) return 10;
    const numbers = draft.value.lines
      .map((line) => Number(line.sortNo))
      .filter((value) => Number.isFinite(value));
    return numbers.length > 0 ? Math.max(...numbers) + 10 : 10;
  })();

  const callbacks: BomViewCallbacks = {
    onSelect: (pathKey) => setSelection({ contextKey, key: pathKey }),
    onEditLine,
    onAddLine: () => {
      if (permission.mode === 'edit') setPicker({ mode: 'add' });
    },
    onReplaceComponent: (lineKey) => {
      if (permission.mode === 'edit') setPicker({ mode: 'replace', lineKey });
    },
    onRemoveLine,
    onSave: () => void onSave(),
    onDiscard: () => setDiscardOpen(true),
    onRebase: () => {
      draft.rebase();
      save.clearError();
      setServerFieldErrors({});
      setClientSaveError(null);
    },
    onReload: () => {
      void dataQuery.reload();
      void revisionsQuery.reload();
    },
    onOpenPart,
  };

  const revisions = revisionsQuery.data?.items ?? [];
  const effectiveDiffFrom = diffFrom || revisions[1]?.revisionId || revisions[0]?.revisionId || '';
  const effectiveDiffTo = diffTo || revisions[0]?.revisionId || '';

  const diffQuery = useScopedQuery<PdmItemResponse<BomDiff>>({
    scopeId: scoped.id,
    targetId: `bom-diff:${bomId}:${diffTarget?.from ?? 'none'}:${diffTarget?.to ?? 'none'}`,
    enabled: !!diffTarget,
    load: (ctx) => pdmApi.getBomDiff(scoped.id, bomId, diffTarget!.from, diffTarget!.to, ctx),
  });

  const fixedNotFound =
    !!revisionId &&
    dataQuery.status === 'error' &&
    dataQuery.error instanceof ApiError &&
    dataQuery.error.status === 404;
  const latestState = detail?.revision.state;
  const isLatestRevision = !!detail && detail.revision.revisionId === detail.latestRevisionId;
  const canCreateRevision =
    !!detail &&
    permissions.canEditDraft(detail.ownerId) &&
    isLatestRevision &&
    (latestState === 'IN_WORK' || latestState === 'RELEASED');
  const revisionCreateDisabledReason =
    draft.dirty || conflict || save.pending ? '저장하지 않은 초안을 먼저 저장하거나 충돌을 해결하세요.' : undefined;

  return (
    <div className="space-y-4" data-testid="pdm-bom-container">
      {data && detail && root && (
        <div className="border border-[#e0e0e0] bg-[#f4f4f4] p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label htmlFor="pdm-bom-revision-select" className="text-[#525252]">
                BOM 개정
              </label>
              <select
                id="pdm-bom-revision-select"
                data-testid="pdm-bom-revision-select"
                value={revisionId ?? 'latest'}
                onChange={(e) => onSelectRevision(e.target.value === 'latest' ? null : e.target.value)}
                className="h-8 bg-white border border-[#8d8d8d] px-2 text-xs text-[#161616]"
              >
                <option value="latest">
                  최신 ({formatPdmRevisionLabel(detail.revision.revisionLabel, detail.revision.iteration)})
                </option>
                {revisions.map((rev) => (
                  <option key={rev.revisionId} value={rev.revisionId}>
                    {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
                  </option>
                ))}
              </select>
              <StatusBadge
                tone={revisionTone(detail.revision.state)}
                label={`${formatPdmRevisionLabel(detail.revision.revisionLabel, detail.revision.iteration)} · ${LIFECYCLE_LABELS[detail.revision.state]}`}
              />
              {revisionId && <StatusBadge tone="neutral" label="고정 개정" />}
              <span className="text-[11px] text-[#525252] font-mono-num">
                루트 {detail.rootPartNumber} {root.partRevision}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/pdm/parts?scope=${encodeURIComponent(scoped.id)}&part=${encodeURIComponent(detail.rootPartId)}&revision=${encodeURIComponent(detail.rootPartRevisionId)}`}
                className="text-xs text-[#0f62fe] hover:underline"
                data-testid="pdm-bom-root-part-link"
              >
                루트 품목 상세·역조회
              </Link>
              {canCreateRevision && latestState === 'IN_WORK' && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-bom-new-iteration-btn"
                  disabled={!!revisionCreateDisabledReason || revisionMutation.pending}
                  disabledReason={revisionCreateDisabledReason}
                  onClick={() => {
                    setRevisionNote('');
                    setRevisionModal('NEW_ITERATION');
                  }}
                >
                  <History className="w-3.5 h-3.5" aria-hidden="true" />
                  새 반복
                </Button>
              )}
              {canCreateRevision && latestState === 'RELEASED' && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-bom-new-revision-btn"
                  disabled={!!revisionCreateDisabledReason || revisionMutation.pending}
                  disabledReason={revisionCreateDisabledReason}
                  onClick={() => {
                    setRevisionNote('');
                    setRevisionModal('NEW_REVISION');
                  }}
                >
                  <History className="w-3.5 h-3.5" aria-hidden="true" />
                  새 개정
                </Button>
              )}
              <Button
                variant="tertiary"
                size="sm"
                data-testid="pdm-bom-reload-btn"
                onClick={() => {
                  void dataQuery.reload();
                  void revisionsQuery.reload();
                }}
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                다시 조회
              </Button>
            </div>
          </div>
          {dataQuery.error ? (
            <ErrorBanner error={toDisplayError(dataQuery.error)} onReload={() => void dataQuery.reload()} />
          ) : null}
        </div>
      )}

      {fixedNotFound && (
        <p
          role="alert"
          data-testid="pdm-bom-fixed-revision-error"
          className="border border-[#da1e28] bg-white p-3 text-sm text-[#161616]"
        >
          요청한 고정 개정을 찾을 수 없습니다. 최신 개정으로 대체하지 않습니다.
          {revisionId && <span className="block text-xs text-[#525252] mt-1 font-mono-num">revisionId: {revisionId}</span>}
        </p>
      )}

      <View
        contextKey={contextKey}
        load={load}
        root={root}
        rows={rows}
        selectedKey={selectedKey}
        permission={permission}
        draft={draftState}
        {...callbacks}
      />

      {data && detail && (
        <section className="border border-[#e0e0e0] bg-white p-4 space-y-3" aria-label="BOM 개정 비교" data-testid="pdm-bom-diff-panel">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#161616]">개정 비교 (diff)</h3>
              <p className="text-[11px] text-[#525252]">lineKey로 대응시킨 추가·삭제·수량·개정·속성 변경을 보여줍니다.</p>
            </div>
          </div>
          {revisions.length < 2 ? (
            <p className="text-xs text-[#525252]" data-testid="pdm-bom-diff-empty">
              비교할 개정이 두 개 이상 있어야 합니다. 새 반복을 만들어 라인을 바꾼 뒤 비교하세요.
            </p>
          ) : (
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <label htmlFor="pdm-bom-diff-from" className="block text-[11px] text-[#525252] mb-1">
                  이전 개정
                </label>
                <select
                  id="pdm-bom-diff-from"
                  data-testid="pdm-bom-diff-from"
                  value={effectiveDiffFrom}
                  onChange={(e) => {
                    setDiffFrom(e.target.value);
                    setDiffValidation(null);
                  }}
                  className="h-8 bg-white border border-[#8d8d8d] px-2 text-xs"
                >
                  {revisions.map((rev) => (
                    <option key={rev.revisionId} value={rev.revisionId}>
                      {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="pdm-bom-diff-to" className="block text-[11px] text-[#525252] mb-1">
                  이후 개정
                </label>
                <select
                  id="pdm-bom-diff-to"
                  data-testid="pdm-bom-diff-to"
                  value={effectiveDiffTo}
                  onChange={(e) => {
                    setDiffTo(e.target.value);
                    setDiffValidation(null);
                  }}
                  className="h-8 bg-white border border-[#8d8d8d] px-2 text-xs"
                >
                  {revisions.map((rev) => (
                    <option key={rev.revisionId} value={rev.revisionId}>
                      {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
                    </option>
                  ))}
                </select>
              </div>
              <Button
                variant="primary"
                size="sm"
                data-testid="pdm-bom-diff-btn"
                disabled={!effectiveDiffFrom || !effectiveDiffTo}
                onClick={() => {
                  if (effectiveDiffFrom === effectiveDiffTo) {
                    setDiffValidation('서로 다른 두 개정을 선택하세요.');
                    return;
                  }
                  setDiffValidation(null);
                  if (diffTarget && diffTarget.from === effectiveDiffFrom && diffTarget.to === effectiveDiffTo) {
                    void diffQuery.reload();
                  } else {
                    setDiffTarget({ from: effectiveDiffFrom, to: effectiveDiffTo });
                  }
                }}
              >
                비교
              </Button>
            </div>
          )}
          {diffValidation && (
            <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-bom-diff-validation">
              {diffValidation}
            </p>
          )}
          {diffTarget && (
            <div className="space-y-2" data-testid="pdm-bom-diff-result">
              <ErrorBanner error={toDisplayError(diffQuery.error)} onReload={() => void diffQuery.reload()} />
              {diffQuery.status === 'loading' ? (
                <LoadingState label="개정 차이를 계산하는 중입니다..." />
              ) : diffQuery.data ? (
                diffQuery.data.item.entries.length === 0 ? (
                  <EmptyState title="변경된 라인이 없습니다." description="두 개정의 라인이 lineKey 기준으로 동일합니다." />
                ) : (
                  <ul className="divide-y divide-[#e0e0e0] border border-[#e0e0e0]">
                    {diffQuery.data.item.entries.map((entry, index) => (
                      <li key={`${entry.lineKey}:${index}`} className="p-2.5 space-y-1 text-xs" data-testid={`pdm-bom-diff-entry-${entry.lineKey}-${index}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-num text-[11px] text-[#525252]">{entry.lineKey}</span>
                          {entry.kinds.map((kind) => (
                            <StatusBadge key={kind} tone={kind === 'ADDED' ? 'success' : kind === 'REMOVED' ? 'error' : 'warning'} label={BOM_DIFF_KIND_LABELS[kind]} />
                          ))}
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <div className="border border-[#e0e0e0] p-2 bg-[#f4f4f4]">
                            <p className="text-[11px] text-[#525252] mb-0.5">이전</p>
                            {entry.before ? (
                              <p className="text-[#161616] font-mono-num break-all">
                                {entry.before.childPartNumber} {entry.before.childPartName} · {entry.before.quantity} {entry.before.unit} · {formatPdmRevisionLabel(entry.before.childPartRevisionLabel, entry.before.childPartIteration)}
                              </p>
                            ) : (
                              <p className="text-[#525252]">없음</p>
                            )}
                          </div>
                          <div className="border border-[#e0e0e0] p-2 bg-white">
                            <p className="text-[11px] text-[#525252] mb-0.5">이후</p>
                            {entry.after ? (
                              <p className="text-[#161616] font-mono-num break-all">
                                {entry.after.childPartNumber} {entry.after.childPartName} · {entry.after.quantity} {entry.after.unit} · {formatPdmRevisionLabel(entry.after.childPartRevisionLabel, entry.after.childPartIteration)}
                              </p>
                            ) : (
                              <p className="text-[#525252]">없음</p>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )
              ) : null}
            </div>
          )}
        </section>
      )}

      {draft.value && detail && (
        <p className="text-[11px] text-[#525252]" data-testid="pdm-bom-edit-hint">
          직접 하위 라인만 편집할 수 있으며 하위 BOM 안의 행은 그 BOM에서 고칩니다. 편집 시작 버전은 기준 v
          {draft.baseVersion ?? '—'}이며 저장은 If-Match로 그 버전을 보냅니다.
        </p>
      )}

      {picker && (
        <BomPartPickerModal
          scoped={scoped}
          mode={picker.mode}
          initialLine={initialLineForPicker}
          defaultSortNo={defaultSortNo}
          onClose={() => setPicker(null)}
          onSubmit={applyPicker}
        />
      )}

      <Modal open={discardOpen} title="BOM 변경 내용을 버릴까요?" onClose={() => setDiscardOpen(false)} testId="pdm-bom-discard-modal">
        <p className="text-sm text-[#161616]">저장하지 않은 라인 변경을 모두 버리고 최신 서버 내용으로 되돌립니다.</p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={() => setDiscardOpen(false)}>
            취소
          </Button>
          <Button
            variant="danger"
            size="md"
            data-testid="pdm-bom-discard-confirm"
            onClick={() => {
              draft.discard();
              save.clearError();
              setServerFieldErrors({});
              setClientSaveError(null);
              setDiscardOpen(false);
            }}
          >
            버리기
          </Button>
        </div>
      </Modal>

      <Modal
        open={revisionModal !== null}
        title={revisionModal === 'NEW_REVISION' ? 'BOM 새 개정 만들기' : 'BOM 새 반복 만들기'}
        subtitle={
          detail
            ? `${detail.rootPartNumber} · ${formatPdmRevisionLabel(detail.revision.revisionLabel, detail.revision.iteration)}`
            : undefined
        }
        onClose={() => setRevisionModal(null)}
        testId="pdm-bom-revision-modal"
      >
        {revisionModal && detail && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void (async () => {
                const outcome = await revisionMutation.run(
                  {
                    change: revisionModal,
                    rootPartRevisionId: detail.rootPartRevisionId,
                    note: revisionNote.trim() || null,
                  },
                  dataQuery.data?.detailScopeVersion ?? 0,
                );
                if (outcome.kind === 'applied') {
                  setRevisionModal(null);
                  setRevisionNote('');
                  onSelectRevision(null);
                  await dataQuery.reload();
                  await revisionsQuery.reload();
                  onListChanged();
                }
              })();
            }}
          >
            <ErrorBanner error={toDisplayError(revisionMutation.error)} />
            <p className="text-xs text-[#525252]">
              {revisionModal === 'NEW_REVISION'
                ? '발행된 BOM 다음 개정(B.1 등)을 만들고 라인과 lineKey를 복사합니다.'
                : '작성 중인 최신 BOM의 다음 반복(A.2 등)을 만들고 라인과 lineKey를 복사합니다.'}
            </p>
            <div>
              <label htmlFor="pdm-bom-revision-note" className="block text-xs font-semibold text-[#161616] mb-1">
                메모 (선택)
              </label>
              <textarea
                id="pdm-bom-revision-note"
                data-testid="pdm-bom-revision-note"
                rows={2}
                className="carbon-input"
                value={revisionNote}
                onChange={(e) => setRevisionNote(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="tertiary" size="md" onClick={() => setRevisionModal(null)}>
                취소
              </Button>
              <Button
                variant="primary"
                size="md"
                type="submit"
                disabled={revisionMutation.pending}
                data-testid="pdm-bom-revision-confirm"
              >
                {revisionMutation.pending ? '만드는 중...' : '만들기'}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
};

const BomPartPickerModal: React.FC<{
  scoped: PdmScope;
  mode: 'add' | 'replace';
  initialLine?: BomDraftLine;
  defaultSortNo: number;
  onClose: () => void;
  onSubmit: (line: BomDraftLine) => void;
}> = ({ scoped, mode, initialLine, defaultSortNo, onClose, onSubmit }) => {
  const [partId, setPartId] = useState(initialLine?.childPartId ?? '');
  const [revisionId, setRevisionId] = useState(initialLine?.childPartRevisionId ?? '');
  const [childBomId, setChildBomId] = useState(initialLine?.childBomId ?? '');
  const [childBomRevisionId, setChildBomRevisionId] = useState(initialLine?.childBomRevisionId ?? '');
  const [quantity, setQuantity] = useState(initialLine?.quantity ?? '1');
  const [unit, setUnit] = useState(initialLine?.unit ?? 'EA');
  const [note, setNote] = useState(initialLine?.note ?? '');
  const [sortNo, setSortNo] = useState(initialLine?.sortNo ?? String(defaultSortNo));
  const [formError, setFormError] = useState<string | null>(null);

  const partsQuery = useScopedQuery<PdmItemsResponse<import('../../../api/types').Part>>({
    scopeId: scoped.id,
    targetId: 'bom-picker-parts',
    load: (ctx) => pdmApi.listParts(scoped.id, '', ctx),
  });

  const revisionsQuery = useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scoped.id,
    targetId: `bom-picker-revs:${partId || 'none'}`,
    enabled: !!partId,
    load: (ctx) => pdmApi.listPartRevisions(scoped.id, partId, ctx),
  });
  const bomsQuery = useScopedQuery<PdmItemsResponse<BomSummary>>({
    scopeId: scoped.id,
    targetId: `bom-picker-boms:${partId || 'none'}`,
    enabled: !!partId,
    load: (ctx) => pdmApi.listBoms(scoped.id, partId, ctx),
  });
  const childBomRevisionsQuery = useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scoped.id,
    targetId: `bom-picker-child-bom-revs:${childBomId || 'none'}`,
    enabled: !!childBomId,
    load: (ctx) => pdmApi.listBomRevisions(scoped.id, childBomId, ctx),
  });
  const childBomDetailQuery = useScopedQuery<PdmItemResponse<BomDetail>>({
    scopeId: scoped.id,
    targetId: `bom-picker-child-bom-detail:${childBomId || 'none'}:${childBomRevisionId || 'none'}`,
    enabled: !!childBomId && !!childBomRevisionId,
    load: (ctx) => pdmApi.getBom(scoped.id, childBomId, childBomRevisionId || null, ctx),
  });

  const parts = partsQuery.data?.items ?? [];
  const selectedPart = parts.find((part) => part.id === partId) ?? null;
  const revisions = revisionsQuery.data?.items ?? [];
  const childBoms = bomsQuery.data?.items ?? [];
  const childBomRevisions = childBomRevisionsQuery.data?.items ?? [];
  const selectedRevision =
    revisions.find((rev) => rev.revisionId === revisionId) ??
    (selectedPart && selectedPart.revision.revisionId === revisionId ? selectedPart.revision : null);
  const selectedChildBomRevision =
    childBomRevisions.find((rev) => rev.revisionId === childBomRevisionId) ?? null;
  const selectedChildBomDetail = childBomDetailQuery.data?.item ?? null;
  const childBomPending =
    !!childBomId &&
    (childBomRevisionsQuery.status === 'loading' ||
      !selectedChildBomRevision ||
      childBomDetailQuery.status === 'loading' ||
      !selectedChildBomDetail ||
      selectedChildBomDetail.id !== childBomId ||
      selectedChildBomDetail.revision.revisionId !== childBomRevisionId ||
      selectedChildBomDetail.rootPartRevisionId !== revisionId);

  useEffect(() => {
    if (!partId) return;
    if (initialLine && partId === initialLine.childPartId && revisionId === initialLine.childPartRevisionId) {
      // 교체 모드의 초기 선택은 그대로 둔다.
      return;
    }
    if (!revisionId) {
      const part = partsQuery.data?.items.find((item) => item.id === partId);
      if (part) setRevisionId(part.revision.revisionId);
    }
  }, [partId, revisionId, partsQuery.data, initialLine]);

  useEffect(() => {
    if (!childBomId || !childBomRevisionId) return;
    const detail = childBomDetailQuery.data?.item;
    if (!detail) return;
    if (detail.id !== childBomId || detail.revision.revisionId !== childBomRevisionId) return;
    if (revisionId !== detail.rootPartRevisionId) setRevisionId(detail.rootPartRevisionId);
  }, [childBomId, childBomRevisionId, childBomDetailQuery.data, revisionId]);

  const pickPart = (nextPartId: string) => {
    setPartId(nextPartId);
    setChildBomId('');
    setChildBomRevisionId('');
    const part = parts.find((item) => item.id === nextPartId);
    setRevisionId(part?.revision.revisionId ?? '');
    setFormError(null);
  };

  const pickRevision = (nextRevisionId: string) => {
    if (childBomId && nextRevisionId !== revisionId) {
      setChildBomId('');
      setChildBomRevisionId('');
    }
    setRevisionId(nextRevisionId);
  };

  const pickChildBom = (nextBomId: string) => {
    if (!nextBomId) {
      setChildBomId('');
      setChildBomRevisionId('');
      return;
    }
    const bom = childBoms.find((item) => item.id === nextBomId);
    if (!bom) return;
    setChildBomId(bom.id);
    const preferredPinned =
      initialLine?.childBomId === bom.id && initialLine.childBomRevisionId ? initialLine.childBomRevisionId : null;
    const nextRevisionId = preferredPinned ?? bom.revision.revisionId;
    setChildBomRevisionId(nextRevisionId);
    if (nextRevisionId === bom.revision.revisionId) setRevisionId(bom.rootPartRevisionId);
    setFormError(null);
  };

  const pickChildBomRevision = (nextRevisionId: string) => {
    setChildBomRevisionId(nextRevisionId);
    setFormError(null);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!partId || !selectedPart) {
      setFormError('자품목을 선택하세요.');
      return;
    }
    if (!revisionId || !selectedRevision) {
      setFormError('고정할 자품목 개정을 선택하세요.');
      return;
    }
    if (childBomId) {
      if (!childBomRevisionId) {
        setFormError('고정할 하위 BOM 개정을 선택하세요.');
        return;
      }
      if (childBomPending || !selectedChildBomDetail) {
        setFormError('하위 BOM 개정 정보를 불러온 뒤 다시 시도하세요.');
        return;
      }
      if (selectedChildBomDetail.id !== childBomId || selectedChildBomDetail.revision.revisionId !== childBomRevisionId) {
        setFormError('선택한 하위 BOM 개정 정보가 일치하지 않습니다.');
        return;
      }
      if (selectedChildBomDetail.rootPartRevisionId !== selectedRevision.revisionId) {
        setFormError('하위 BOM 루트 개정과 자품목 개정이 일치하지 않습니다.');
        return;
      }
    }
    const errors = [
      validateQuantity(quantity),
      validateUnit(unit),
      validateNote(note),
      validateSortNo(sortNo),
    ].filter((message): message is string => !!message);
    if (errors.length > 0) {
      setFormError(errors[0]);
      return;
    }
    onSubmit({
      lineKey: initialLine?.lineKey ?? '',
      temp: initialLine?.temp ?? true,
      sortNo: sortNo.trim(),
      childPartId: selectedPart.id,
      childPartRevisionId: selectedRevision.revisionId,
      childBomId: childBomId || null,
      childBomRevisionId: childBomRevisionId || null,
      quantity: quantity.trim(),
      unit: unit.trim(),
      note,
      childPartNumber: selectedPart.number,
      childPartName: selectedPart.name,
      childPartRevisionLabel: selectedRevision.revisionLabel,
      childPartIteration: selectedRevision.iteration,
    });
  };

  const queryError =
    partsQuery.error ??
    revisionsQuery.error ??
    bomsQuery.error ??
    childBomRevisionsQuery.error ??
    childBomDetailQuery.error;

  return (
    <Modal
      open
      title={mode === 'replace' ? '자품목 교체' : '하위 품목 추가'}
      subtitle={scoped.name}
      onClose={onClose}
      maxWidthClass="max-w-2xl"
      testId="pdm-bom-picker-modal"
    >
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner error={toDisplayError(queryError)} />
        {formError && (
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-bom-picker-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-bom-picker-part" className="block text-xs font-semibold text-[#161616] mb-1">
            자품목
          </label>
          <select
            id="pdm-bom-picker-part"
            data-testid="pdm-bom-picker-part"
            value={partId}
            disabled={partsQuery.status === 'loading'}
            onChange={(e) => pickPart(e.target.value)}
            className="h-9 w-full bg-[#f4f4f4] border-b border-[#8d8d8d] px-2 text-sm"
          >
            <option value="">{partsQuery.status === 'loading' ? '품목 불러오는 중...' : parts.length === 0 ? '등록된 품목 없음' : '품목 선택'}</option>
            {parts.map((part) => (
              <option key={part.id} value={part.id}>
                {part.number} — {part.name} ({formatPdmRevisionLabel(part.revision.revisionLabel, part.revision.iteration)}{' '}
                {LIFECYCLE_LABELS[part.revision.state]})
              </option>
            ))}
          </select>
          {selectedPart && (
            <p className="text-[11px] text-[#525252] mt-1">
              단위 {selectedPart.unit} · 소유자 {selectedPart.ownerId.slice(0, 8)} · {selectedPart.name}
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="pdm-bom-picker-revision" className="block text-xs font-semibold text-[#161616] mb-1">
              고정 자품목 개정
            </label>
            <select
              id="pdm-bom-picker-revision"
              data-testid="pdm-bom-picker-revision"
              value={revisionId}
              disabled={!partId || revisionsQuery.status === 'loading' || (!!childBomId && childBomDetailQuery.status === 'loading')}
              onChange={(e) => pickRevision(e.target.value)}
              className="h-9 w-full bg-[#f4f4f4] border-b border-[#8d8d8d] px-2 text-sm"
            >
              <option value="">{revisionsQuery.status === 'loading' ? '개정 불러오는 중...' : '개정 선택'}</option>
              {revisions.map((rev) => (
                <option key={rev.revisionId} value={rev.revisionId}>
                  {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="pdm-bom-picker-child-bom" className="block text-xs font-semibold text-[#161616] mb-1">
              하위 BOM (선택)
            </label>
            <select
              id="pdm-bom-picker-child-bom"
              data-testid="pdm-bom-picker-child-bom"
              value={childBomId}
              disabled={!partId || bomsQuery.status === 'loading'}
              onChange={(e) => pickChildBom(e.target.value)}
              className="h-9 w-full bg-[#f4f4f4] border-b border-[#8d8d8d] px-2 text-sm"
            >
              <option value="">하위 BOM 없음</option>
              {childBoms.map((bom) => (
                <option key={bom.id} value={bom.id}>
                  {bom.rootPartNumber} {bom.rootPartName}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="pdm-bom-picker-child-bom-revision" className="block text-xs font-semibold text-[#161616] mb-1">
              하위 BOM 개정 (선택)
            </label>
            <select
              id="pdm-bom-picker-child-bom-revision"
              data-testid="pdm-bom-picker-child-bom-revision"
              value={childBomRevisionId}
              disabled={!childBomId || childBomRevisionsQuery.status === 'loading'}
              onChange={(e) => pickChildBomRevision(e.target.value)}
              className="h-9 w-full bg-[#f4f4f4] border-b border-[#8d8d8d] px-2 text-sm"
            >
              <option value="">
                {!childBomId
                  ? '하위 BOM 없음'
                  : childBomRevisionsQuery.status === 'loading'
                    ? '하위 BOM 개정 불러오는 중...'
                    : '하위 BOM 개정 선택'}
              </option>
              {childBomRevisions.map((rev) => (
                <option key={rev.revisionId} value={rev.revisionId}>
                  {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-end">
            {childBomId ? (
              <p
                className="text-[11px] text-[#525252] break-all"
                data-testid="pdm-bom-picker-child-bom-pin"
              >
                {childBomRevisionsQuery.status === 'loading'
                  ? '하위 BOM 개정을 불러오는 중입니다.'
                  : selectedChildBomRevision
                    ? `고정 하위 BOM 개정 ${formatPdmRevisionLabel(
                        selectedChildBomRevision.revisionLabel,
                        selectedChildBomRevision.iteration,
                      )} (${LIFECYCLE_LABELS[selectedChildBomRevision.state]}) · ${selectedChildBomRevision.revisionId}`
                    : '선택한 하위 BOM 개정이 없습니다.'}
              </p>
            ) : (
              <p className="text-[11px] text-[#525252]">하위 BOM을 연결하지 않습니다.</p>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="pdm-bom-picker-quantity" className="block text-xs font-semibold text-[#161616] mb-1">
              수량
            </label>
            <input
              id="pdm-bom-picker-quantity"
              data-testid="pdm-bom-picker-quantity"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="carbon-input font-mono-num"
              inputMode="decimal"
              autoComplete="off"
            />
          </div>
          <div>
            <label htmlFor="pdm-bom-picker-unit" className="block text-xs font-semibold text-[#161616] mb-1">
              단위
            </label>
            <input
              id="pdm-bom-picker-unit"
              data-testid="pdm-bom-picker-unit"
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
              className="carbon-input"
              autoComplete="off"
            />
          </div>
          <div>
            <label htmlFor="pdm-bom-picker-sort" className="block text-xs font-semibold text-[#161616] mb-1">
              순서
            </label>
            <input
              id="pdm-bom-picker-sort"
              data-testid="pdm-bom-picker-sort"
              value={sortNo}
              onChange={(e) => setSortNo(e.target.value)}
              className="carbon-input font-mono-num"
              inputMode="numeric"
              autoComplete="off"
            />
          </div>
        </div>
        <div>
          <label htmlFor="pdm-bom-picker-note" className="block text-xs font-semibold text-[#161616] mb-1">
            비고 (선택, 1000자 이하)
          </label>
          <textarea
            id="pdm-bom-picker-note"
            data-testid="pdm-bom-picker-note"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="carbon-input"
          />
        </div>
        <p className="text-[11px] text-[#525252]">
          저장 전 새 행은 겹치지 않는 임시 lineKey를 쓰며 저장 요청에서 lineKey: null로 보냅니다. 저장되면 서버가 발급한 키로 선택을 옮깁니다.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            type="submit"
            disabled={!partId || partsQuery.status === 'loading' || revisionsQuery.status === 'loading' || childBomPending}
            data-testid="pdm-bom-picker-submit"
          >
            {mode === 'replace' ? '교체 적용' : '라인 추가'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

export default BomContainer;
