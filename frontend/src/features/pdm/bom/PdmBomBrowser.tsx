import React, { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { FileUp, Plus, Search } from 'lucide-react';
import { LIFECYCLE_LABELS } from '../../../api/labels';
import { ApiError } from '../../../api/client';
import { pdmApi } from '../../../api/pdm';
import type {
  BomCreate,
  BomDetail,
  BomSummary,
  BomUsage,
  BomUsageFilter,
  MbomCreate,
  Part,
  PdmItemsResponse,
  PdmRevisionView,
  PdmScope,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery, type ScopedQuery } from '../../../hooks';
import type { BomViewProps } from '../contract/bomView';
import { isReadDenial } from '../change/ecnReadAccess';
import { PdmListError } from '../common/PdmListError';
import { PdmListPager } from '../common/PdmListPager';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmRevisionBadge } from '../common/PdmRevisionBadge';
import { PdmScopeHeader, useReloadListBehindScope } from '../common/PdmScopeHeader';
import { formatPdmRevisionLabel, toDisplayError, validateRequiredText } from '../common/pdmHelpers';
import { partUrl } from '../common/pdmLinks';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { usePdmPagedList } from '../common/usePdmPagedList';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { BomRevisionRefresh, useBomRevisionRefresh, type BomRefreshTarget } from './useBomRevisionRefresh';
import { BomContainer, type EbomImportState } from './BomContainer';
import { BomRevisionOptions } from './BomRevisionOptions';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { PdmOutdatedNote, PdmReadError } from '../parts/PdmReadError';
import { PdmBulkImportModal, useSentImports } from './PdmBulkImportModal';
import { useListedBomOwner } from './useListedBomOwner';
import { useVanishedFocus } from '../../pms/wbs/useWbsVisit';

const BOM_SELECTION_KEYS = ['bom', 'bomRev'] as const;
const FILTER_DELAY_MS = 300;

export interface PdmBomBrowserProps {
  View: React.ComponentType<BomViewProps>;
}

/**
 * BOM 화면의 데이터·선택·명령 컨테이너. 표시 컴포넌트는 D의 `BomView`를 prop으로 주입받는다.
 * (실제 import는 PdmBomPage가 담당하며, 테스트는 테스트 전용 View를 넘긴다.)
 */
export const PdmBomBrowser: React.FC<PdmBomBrowserProps> = ({ View }) => {
  const scopeState = usePdmScope();
  const locale = useCurrentLocale();
  const { currentLogin, sessionEpoch } = useSession();
  const [params, setParams] = useSearchParams();
  const requested = params.get('scope');
  // 생략 링크의 첫 주소 교체가 반영되기 전에도 이 기록의 선택은 처음 열린 범위에 속한다.
  const { key: locationKey } = useLocation();
  const linkKey = !requested && params.has('bom') ? JSON.stringify([currentLogin, sessionEpoch, locationKey]) : null;
  const [binding, setBinding] = useState<{ key: string; scopeId: string } | null>(null);
  const firstScope = binding && binding.key === linkKey ? binding.scopeId : null;
  if (linkKey && !firstScope && scopeState.scopeId) {
    setBinding({ key: linkKey, scopeId: scopeState.scopeId });
  } else if (binding && binding.key !== linkKey) {
    setBinding(null);
  }
  const selectionScope = requested || firstScope;
  const scopeKey = JSON.stringify([currentLogin, sessionEpoch, scopeState.scopeId]);
  // 자동 범위 재조회에서 같은 범위가 다시 와도 거절된 목록을 반복 호출하지 않는다.
  const [denied, setDenied] = useState<{ key: string; retryFrom?: PdmScope } | null>(null);
  const blocked = denied?.key === scopeKey && (!denied.retryFrom || denied.retryFrom === scopeState.scope);
  // 주소 교체가 반영되기 전 재조회·오류로 목록이 유지돼도 다른 범위의 선택은 전달하지 않는다.
  const scopeMismatch = !!selectionScope && selectionScope !== scopeState.scopeId;
  const fallback = scopeState.query.status === 'ready' && (
    scopeMismatch || (!requested && !!denied && denied.key !== scopeKey && params.has('bom'))
  );
  const hideWorkspace = fallback || (scopeState.scope !== null && scopeMismatch);
  const reloadScopes = scopeState.reloadScopes;
  const checkAccess = blocked && !denied.retryFrom;
  useEffect(() => {
    if (checkAccess) void reloadScopes();
  }, [checkAccess, reloadScopes]);
  useEffect(() => {
    if (denied && !blocked) setDenied(null);
  }, [denied, blocked]);
  useEffect(() => {
    // 자동 선택된 다른 범위에 이전 BOM과 고정 개정을 보내기 전에 주소를 정리한다.
    // 범위를 생략한 딥링크도 처음 열린 범위에 묶어 둔다.
    if (!fallback && (!linkKey || scopeMismatch || !scopeState.scopeId)) return;
    const next = new URLSearchParams(params);
    if (scopeState.scopeId) next.set('scope', scopeState.scopeId);
    else next.delete('scope');
    if (fallback) for (const key of BOM_SELECTION_KEYS) next.delete(key);
    setParams(next, { replace: true });
  }, [fallback, linkKey, scopeMismatch, params, scopeState.scopeId, setParams]);
  const refresh = React.useRef<BomRefreshTarget | null>(null);
  const navigate = useNavigate();
  // 어느 범위에 보낸 반영이든 결과가 정해지면 화면의 범위 버전을 새로 받는다.
  useOnImportSettled(null, () => void scopeState.reloadScopes());
  useResetSelectionOnUserSwitch(BOM_SELECTION_KEYS);

  // 읽기가 거절돼 작업 영역과 함께 초점이 사라지면 이 자리가 받는다. 이어서 남은 범위가 열려도 떠날 때까지 그대로 둔다.
  const closed = blocked || hideWorkspace;
  const workspaceRef = React.useRef<HTMLDivElement>(null);
  const [holdsFocus, setHoldsFocus] = useState(false);
  const focusWatch = useVanishedFocus(() => {
    if (closed) workspaceRef.current?.focus();
  });

  return (
    <div className="space-y-6" data-testid="pdm-bom-page">
      <PdmScopeHeader
        scopeState={blocked ? {
          ...scopeState,
          reloadScopes: () => {
            if (scopeState.scope) setDenied({ key: scopeKey, retryFrom: scopeState.scope });
            return scopeState.reloadScopes();
          },
        } : scopeState}
        title="BOM (자재 명세서)"
        description="다단계 EBOM 구조와 개정을 편집하고 발행된 EBOM으로 MBOM을 만들며, 경로별 전개·역조회·개정 diff를 제공합니다. 하위 BOM은 고정된 루트 개정과 자품목 개정이 일치해야 합니다."
      />
      <div
        ref={workspaceRef}
        tabIndex={closed || holdsFocus ? -1 : undefined}
        className="focus-visible:outline-2 focus-visible:outline-carbon-focus"
        onFocus={(e) => {
          focusWatch.onFocus(e);
          if (e.target === e.currentTarget) setHoldsFocus(true);
        }}
        onBlur={(e) => {
          focusWatch.onBlur(e);
          if (e.target === e.currentTarget) setHoldsFocus(false);
        }}
      >
        {hideWorkspace ? null : blocked ? (
          <p role="alert" data-testid="bom-error-state">{translate(locale, 'pdmBom.readDenied')}</p>
        ) : scopeState.scope ? (
          <BomRevisionRefresh.Provider value={refresh}>
            <BomWorkspace
              key={scopeState.scope.id}
              scope={scopeState.scope}
              onScopeBehind={() => void reloadScopes()}
              onReadDenied={() => setDenied({ key: scopeKey })}
              View={View}
              onOpenPart={(partId, revisionId) => navigate(partUrl(scopeState.scope!.id, partId, revisionId))}
            />
          </BomRevisionRefresh.Provider>
        ) : (
          <PdmNoScope scopeState={scopeState} />
        )}
      </div>
    </div>
  );
};

/** 일괄 반영의 결과(저장·거절·불명)가 정해질 때마다 부른다. 처음 그릴 때는 부르지 않는다. */
function useOnImportSettled(scopeId: string | null, onSettled: () => void) {
  const { settledAt } = useSentImports(scopeId);
  const seen = React.useRef(settledAt);
  useEffect(() => {
    if (seen.current === settledAt) return;
    seen.current = settledAt;
    onSettled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledAt]);
}

const BomWorkspace: React.FC<{
  scope: PdmScope;
  onScopeBehind: () => void;
  onReadDenied: () => void;
  View: React.ComponentType<BomViewProps>;
  onOpenPart: (partId: string, partRevisionId: string) => void;
}> = ({ scope, View, onOpenPart, onReadDenied, onScopeBehind }) => {
  const locale = useCurrentLocale();
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scope, currentUser?.id), [scope, currentUser?.id]);
  const { hasUnsaved } = useUnsavedChanges();
  const bomParam = searchParams.get('bom');
  const bomRevParam = searchParams.get('bomRev');
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editor, setEditor] = useState<EbomImportState | null>(null);
  const [filterText, setFilterText] = useState('');
  // 직접 고른 용도가 없으면 링크로 연 BOM의 실제 용도를 따른다. 주소와 고정 개정은 바꾸지 않는다.
  const [chosenUsage, setChosenUsage] = useState<BomUsageFilter | null>(null);
  const [linkedUsage, setLinkedUsage] = useState<BomUsage | null>(null);
  const usageFilter: BomUsageFilter = chosenUsage ?? linkedUsage ?? 'EBOM';
  const [q, setQ] = useState('');

  // 모든 쪽에서 찾도록 서버에 묻는다. 입력이 멈춘 뒤 한 번만 보낸다.
  useEffect(() => {
    const next = filterText.trim();
    const timer = window.setTimeout(() => setQ(next), next ? FILTER_DELAY_MS : 0);
    return () => window.clearTimeout(timer);
  }, [filterText]);

  useEffect(() => {
    setCreateOpen(false);
    setImportOpen(false);
  }, [sessionEpoch]);

  const { query: listQuery, paging } = usePdmPagedList<BomSummary>({
    scopeId: scope.id,
    listId: `boms:list:${usageFilter}:${q}`,
    load: (page, ctx) => pdmApi.listBomsPage(scope.id, usageFilter, q, page, ctx),
  });
  React.useLayoutEffect(() => {
    const error = listQuery.error;
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) onReadDenied();
  }, [listQuery.error, onReadDenied]);
  useReloadListBehindScope(scope, listQuery);
  useOnImportSettled(scope.id, () => void listQuery.reload());
  useBomRevisionRefresh(scope.id, bomParam ? null : listQuery.reload);
  const boms = listQuery.data?.items ?? [];
  const listedOwner = useListedBomOwner({
    scopeId: scope.id,
    bomId: bomParam,
    usage: usageFilter,
    filtered: q !== '',
    list: listQuery.data,
    onReadDenied,
  });

  const selectBom = (bomId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('scope', scope.id);
    next.set('bom', bomId);
    next.delete('bomRev');
    setSearchParams(next);
  };

  const selectRevision = (bomId: string, revisionId: string | null) => {
    const next = new URLSearchParams(searchParams);
    next.set('scope', scope.id);
    next.set('bom', bomId);
    if (revisionId) next.set('bomRev', revisionId);
    else next.delete('bomRev');
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section tabIndex={-1} className="xl:col-span-4 border border-carbon-hairline bg-carbon-canvas min-w-0 focus-visible:outline-2 focus-visible:outline-carbon-focus" aria-label="BOM 목록">
        <div className="p-3 border-b border-carbon-hairline bg-carbon-surface-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-carbon-ink mr-auto">BOM 목록</h2>
            {permissions.canEdit && (
              <Button variant="tertiary" size="sm" data-testid="pdm-open-import-btn" onClick={() => setImportOpen(true)}>
                <FileUp className="w-3.5 h-3.5" aria-hidden="true" />
                엑셀 일괄 등록
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              data-testid="pdm-open-create-bom-btn"
              disabled={!permissions.canEdit || listQuery.status !== 'ready'}
              disabledReason={
                !permissions.canEdit
                  ? 'EDITOR 또는 MANAGER만 BOM을 만들 수 있습니다.'
                  : '목록을 불러온 뒤 만들 수 있습니다.'
              }
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              새 BOM
            </Button>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-carbon-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <label htmlFor="pdm-bom-filter" className="sr-only">
              BOM 품번·이름·BOM ID 필터
            </label>
            <input
              id="pdm-bom-filter"
              data-testid="pdm-bom-filter-input"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              className="w-full bg-carbon-canvas border border-carbon-hairline pl-8 pr-2 py-1.5 text-xs"
              placeholder="목록 필터 (품번·이름·BOM ID)"
            />
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="pdm-bom-usage-filter" className="text-xs text-carbon-ink-muted">
              용도
            </label>
            <select
              id="pdm-bom-usage-filter"
              data-testid="pdm-bom-usage-filter"
              value={usageFilter}
              onChange={(e) => setChosenUsage(e.target.value as BomUsageFilter)}
              className="h-8 flex-1 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
            >
              <option value="EBOM">EBOM</option>
              <option value="MBOM">MBOM</option>
              <option value="ALL">모두</option>
            </select>
          </div>
          {!permissions.canEdit && (
            <p className="text-[11px] text-carbon-ink-muted" data-testid="pdm-bom-readonly-note">
              현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. BOM 생성·편집은 EDITOR·MANAGER가 소유자일 때만 할 수 있습니다.
            </p>
          )}
        </div>

        <PdmListError query={listQuery} />
        <PdmOutdatedNote query={listQuery} locale={locale} className="px-3 pb-3" />

        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="BOM 목록을 불러오는 중입니다..." />
          </div>
        ) : listQuery.data === null ? null : boms.length === 0 ? (
          <div className="p-3">
            <EmptyState
              title={
                q ? '필터 결과가 없습니다.' : usageFilter === 'MBOM' ? '등록된 MBOM이 없습니다.' : '등록된 BOM이 없습니다.'
              }
              description={
                q
                  ? '다른 품번·이름·BOM ID로 찾아보세요.'
                  : usageFilter === 'MBOM'
                    ? '새 BOM에서 용도를 MBOM으로 고르고 발행된 EBOM을 원본으로 선택하세요.'
                    : '새 BOM으로 루트 품목과 EBOM을 만드세요.'
              }
            />
          </div>
        ) : (
          <ul className="divide-y divide-carbon-hairline" data-testid="pdm-bom-list">
            {boms.map((bom) => {
              const selected = bom.id === bomParam;
              return (
                <li key={bom.id}>
                  <button
                    type="button"
                    data-testid={`pdm-bom-row-${bom.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => selectBom(bom.id)}
                    className={`w-full text-left p-3 space-y-1 transition-colors ${
                      selected ? 'bg-carbon-selected border-l-4 border-l-carbon-accent' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">
                        {bom.rootPartNumber}
                      </span>
                      <PdmRevisionBadge revision={bom.revision} />
                    </div>
                    <p className="text-xs text-carbon-ink">
                      {bom.rootPartName} · {bom.usage}
                    </p>
                    {bom.usage === 'MBOM' && (
                      <p className="flex flex-wrap items-center gap-1.5 text-[11px] text-carbon-ink-muted">
                        <StatusBadge tone="info" label="MBOM" />
                        {bom.source && `원본 EBOM ${formatPdmRevisionLabel(bom.source.revisionLabel, bom.source.iteration)}`}
                      </p>
                    )}
                    <p className="text-[11px] text-carbon-ink-muted">소유자 {userDisplayName(bom.ownerId)}</p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <PdmListPager paging={paging} selectedHidden={bomParam !== null && !boms.some((bom) => bom.id === bomParam)} />
      </section>

      <section className="xl:col-span-8 border border-carbon-hairline bg-carbon-canvas p-4 min-w-0" aria-label="BOM 상세">
        {bomParam ? (
          <BomContainer
            key={`${scope.id}:${bomParam}`}
            listedOwner={listedOwner}
            scoped={scope}
            onImportState={setEditor}
            bomId={bomParam}
            revisionId={bomRevParam}
            View={View}
            onSelectRevision={(nextRevision) => selectRevision(bomParam, nextRevision)}
            onListChanged={() => void listQuery.reload()}
            onScopeBehind={onScopeBehind}
            onReadDenied={onReadDenied}
            onUsageResolved={setLinkedUsage}
            onOpenPart={onOpenPart}
          />
        ) : (
          <EmptyState
            title="BOM을 선택하세요."
            description="왼쪽 목록에서 BOM을 선택하면 트리·편집·개정 diff를 사용할 수 있습니다."
          />
        )}
      </section>

      <CreateBomModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        scope={scope}
        listQuery={listQuery}
        onCreated={(detail) => {
          setCreateOpen(false);
          if (!hasUnsaved()) selectBom(detail.id);
          // 만든 BOM이 목록에 보이게 한다. 용도가 바뀌면 그 목록을 새로 조회한다.
          if (usageFilter !== 'ALL' && usageFilter !== detail.usage) setChosenUsage(detail.usage);
          else void listQuery.reload();
        }}
      />
      <PdmBulkImportModal
        key={sessionEpoch}
        editor={editor}
        open={importOpen && permissions.canEdit}
        onClose={() => setImportOpen(false)}
        scope={scope}
      />
    </div>
  );
};

/** 읽기가 거절되면 앞서 읽은 내용을 감춘다. 오류가 지워지는 다음 읽기 동안에도, 읽기에 성공할 때까지 감춘 채로 둔다. */
function useHiddenOnDenial<T>(query: ScopedQuery<T>): ScopedQuery<T> {
  const [denied, setDenied] = useState(false);
  const hidden = isReadDenial(query.error) || (denied && query.status !== 'ready');
  if (hidden !== denied) setDenied(hidden);
  return hidden ? { ...query, data: null, status: query.status === 'refreshing' ? 'loading' : query.status } : query;
}

const CreateBomModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<BomSummary>>>;
  onCreated: (detail: BomDetail) => void;
}> = ({ open, onClose, scope, listQuery, onCreated }) => {
  const locale = useCurrentLocale();
  const baseVersion = listQuery.data?.scopeVersion ?? null;
  const [rootPartId, setRootPartId] = useState('');
  const [usage, setUsage] = useState<BomUsage>('EBOM');
  const [sourceBomId, setSourceBomId] = useState('');
  const [sourceRevisionId, setSourceRevisionId] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const partsQuery = useHiddenOnDenial(useScopedQuery<PdmItemsResponse<Part>>({
    scopeId: scope.id,
    targetId: 'bom-create-parts',
    enabled: open,
    load: (ctx) => pdmApi.listParts(scope.id, '', ctx),
  }));
  const sourceBomsQuery = useHiddenOnDenial(useScopedQuery<PdmItemsResponse<BomSummary>>({
    scopeId: scope.id,
    targetId: 'mbom-create-sources',
    enabled: open && usage === 'MBOM',
    load: (ctx) => pdmApi.listBoms(scope.id, null, ctx, 'ALL'),
  }));
  const sourceRevisionsQuery = useHiddenOnDenial(useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scope.id,
    targetId: `mbom-create-source-revisions:${sourceBomId || 'none'}`,
    enabled: open && usage === 'MBOM' && !!sourceBomId,
    load: (ctx) => pdmApi.listBomRevisions(scope.id, sourceBomId, ctx),
  }));
  const create = useScopedMutation<
    { usage: 'EBOM'; body: BomCreate } | { usage: 'MBOM'; body: MbomCreate },
    PdmWriteResponse<BomDetail>
  >({
    scopeId: scope.id,
    targetId: 'bom-create',
    send: (input, version, ctx) =>
      input.usage === 'MBOM'
        ? pdmApi.createMbom(scope.id, input.body, version, ctx)
        : pdmApi.createBom(scope.id, input.body, version, ctx),
  });

  useEffect(() => {
    if (!open) {
      setFormError(null);
      setRootPartId('');
      setUsage('EBOM');
      setSourceBomId('');
      setSourceRevisionId('');
      create.clearError();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const parts = partsQuery.data?.items ?? [];
  const selectedPart = parts.find((part) => part.id === rootPartId) ?? null;

  const allBoms = sourceBomsQuery.data?.items ?? [];
  const sourceBoms = allBoms.filter((bom) => bom.usage === 'EBOM');
  const partsWithMbom = new Set(allBoms.filter((bom) => bom.usage === 'MBOM').map((bom) => bom.rootPartId));
  const releasedRevisions = (sourceRevisionsQuery.data?.items ?? []).filter((rev) => rev.state === 'RELEASED');
  /** 고르지 않으면 가장 최근 발행본이다. */
  const sourceRevision =
    releasedRevisions.find((rev) => rev.revisionId === sourceRevisionId) ?? releasedRevisions[0] ?? null;

  /** 입력은 그대로 두고 오류를 지운 뒤 If-Match로 보낼 목록 버전을 새로 받는다. 만들기는 다시 보내지 않는다. */
  const reloadLatest = () => {
    create.clearError();
    void listQuery.reload();
    void partsQuery.reload();
    void sourceBomsQuery.reload();
    void sourceRevisionsQuery.reload();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (baseVersion === null) {
      setFormError('목록을 불러온 뒤 다시 시도하세요.');
      return;
    }
    if (usage === 'MBOM') {
      if (!sourceBomId || !sourceRevision) {
        setFormError('원본으로 쓸 EBOM과 발행된 개정을 선택하세요.');
        return;
      }
    } else if (!selectedPart) {
      setFormError(validateRequiredText('', '루트 품목', 36));
      return;
    }
    const outcome = await create.run(
      usage === 'MBOM'
        ? { usage, body: { sourceBomId, sourceRevisionId: sourceRevision!.revisionId } }
        : {
            usage,
            body: {
              rootPartId: selectedPart!.id,
              rootPartRevisionId: selectedPart!.revision.revisionId,
              usage,
            },
          },
      baseVersion,
    );
    if (outcome.kind === 'applied') {
      onCreated(outcome.result.result);
    }
  };

  return (
    <Modal open={open} title="새 BOM" subtitle={scope.name} onClose={onClose} testId="pdm-create-bom-modal">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <ErrorBanner error={toDisplayError(create.error)} onReload={reloadLatest} />
        <PdmReadError query={listQuery} />
        <PdmReadError query={usage === 'MBOM' ? sourceBomsQuery : partsQuery} />
        <PdmReadError query={sourceRevisionsQuery} />
        {formError && (
          <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-create-bom-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-bom-create-usage" className="block text-xs font-semibold text-carbon-ink mb-1">
            용도
          </label>
          <select
            id="pdm-bom-create-usage"
            data-testid="pdm-bom-create-usage"
            value={usage}
            onChange={(e) => {
              setUsage(e.target.value as BomUsage);
              setFormError(null);
              create.clearError();
            }}
            className="carbon-input"
          >
            <option value="EBOM">EBOM</option>
            <option value="MBOM">MBOM (발행된 EBOM에서 만들기)</option>
          </select>
        </div>
        {usage === 'MBOM' ? (
          <>
            <div>
              <label htmlFor="pdm-mbom-create-source" className="block text-xs font-semibold text-carbon-ink mb-1">
                원본 EBOM
              </label>
              <select
                id="pdm-mbom-create-source"
                data-testid="pdm-mbom-create-source"
                value={sourceBomId}
                disabled={sourceBomsQuery.status === 'loading'}
                onChange={(e) => {
                  setSourceBomId(e.target.value);
                  setSourceRevisionId('');
                }}
                className="carbon-input"
              >
                <option value="">
                  {sourceBomsQuery.status === 'loading'
                    ? 'EBOM 불러오는 중...'
                    : !sourceBomsQuery.data
                      ? 'EBOM을 불러오지 못함'
                    : sourceBoms.length === 0
                      ? '등록된 EBOM 없음'
                      : '원본 EBOM 선택'}
                </option>
                {sourceBoms.map((bom) => (
                  <option key={bom.id} value={bom.id} disabled={partsWithMbom.has(bom.rootPartId)}>
                    {bom.rootPartNumber} — {bom.rootPartName}
                    {partsWithMbom.has(bom.rootPartId) && ' (MBOM 있음)'}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="pdm-mbom-create-revision" className="block text-xs font-semibold text-carbon-ink mb-1">
                발행된 원본 개정
              </label>
              <select
                id="pdm-mbom-create-revision"
                data-testid="pdm-mbom-create-revision"
                value={sourceRevision?.revisionId ?? ''}
                disabled={releasedRevisions.length === 0}
                onChange={(e) => setSourceRevisionId(e.target.value)}
                className="carbon-input"
              >
                {releasedRevisions.length === 0 && (
                  <option value="">
                    {!sourceBomId
                      ? '원본 EBOM을 먼저 선택'
                      : sourceRevisionsQuery.status === 'loading'
                        ? '개정 불러오는 중...'
                        : !sourceRevisionsQuery.data
                          ? '개정을 불러오지 못함'
                        : '발행된 개정 없음 — 먼저 ECO로 발행하세요'}
                  </option>
                )}
                <BomRevisionOptions revisions={releasedRevisions} />
              </select>
              <p className="text-[11px] text-carbon-ink-muted mt-1">
                {translate(locale, 'pdmBom.create.sourcePin')}
              </p>
            </div>
          </>
        ) : (
          <div>
            <label htmlFor="pdm-bom-create-part" className="block text-xs font-semibold text-carbon-ink mb-1">
              루트 품목
            </label>
            <select
              id="pdm-bom-create-part"
              data-testid="pdm-bom-create-part"
              value={rootPartId}
              disabled={partsQuery.status === 'loading'}
              onChange={(e) => setRootPartId(e.target.value)}
              className="carbon-input"
            >
              <option value="">
                {partsQuery.status === 'loading'
                  ? '품목 불러오는 중...'
                  : !partsQuery.data
                    ? '품목을 불러오지 못함'
                  : parts.length === 0
                    ? '등록된 품목 없음 — 먼저 품목을 만드세요'
                    : '루트 품목 선택'}
              </option>
              {parts.map((part) => (
                <option key={part.id} value={part.id}>
                  {part.number} — {part.name} ({formatPdmRevisionLabel(part.revision.revisionLabel, part.revision.iteration)}{' '}
                  {LIFECYCLE_LABELS[part.revision.state]})
                </option>
              ))}
            </select>
            {selectedPart && (
              <p className="text-[11px] text-carbon-ink-muted mt-1">
                루트 개정{' '}
                <span className="font-mono-num">
                  {formatPdmRevisionLabel(selectedPart.revision.revisionLabel, selectedPart.revision.iteration)}
                </span>
                으로 고정합니다. 같은 루트·용도의 BOM은 중복 생성할 수 없습니다.
              </p>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            type="submit"
            disabled={create.pending || (usage === 'MBOM' ? !sourceBomsQuery.data || !sourceRevision : !selectedPart) || baseVersion === null || listQuery.status === 'refreshing'}
            data-testid="pdm-bom-create-submit"
          >
            {create.pending ? '만드는 중...' : 'BOM 만들기'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

export default PdmBomBrowser;
