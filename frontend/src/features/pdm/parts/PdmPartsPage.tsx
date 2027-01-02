import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { History, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { localizedName } from '../../../i18n/codeLabel';
import { useCurrentLocale } from '../../../i18n/I18nContext';
import { codesApi } from '../../../api/codes';
import { ApiError } from '../../../api/client';
import {
  formatUtcDateTime,
  LIFECYCLE_LABELS,
  PDM_READONLY_REASON_LABELS,
} from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomUsageFilter,
  Part,
  PartCreate,
  PartPut,
  PdmItemResponse,
  PdmItemsResponse,
  PdmRevisionCreate,
  PdmRevisionView,
  PdmScope,
  PdmWriteResponse,
  RevisionChange,
  WhereUsedPath,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery } from '../../../hooks';
import { EcnDenial, useEcnReadAccess } from '../change/ecnReadAccess';
import { AutoNumberButton } from '../common/AutoNumberButton';
import { PdmDiscardDraftModal, PdmDraftAlerts } from '../common/PdmDraftFeedback';
import { revisionLockedReason } from '../common/pdmDraftState';
import { PdmListError } from '../common/PdmListError';
import { PdmListPager } from '../common/PdmListPager';
import { PdmNoScope } from '../common/PdmNoScope';
import { lifecycleTone, PdmRevisionBadge } from '../common/PdmRevisionBadge';
import { PdmScopeHeader, useReloadListBehindScope } from '../common/PdmScopeHeader';
import {
  formatPdmRevisionLabel,
  isStaleVersion,
  toDisplayError,
  validateRequiredText,
} from '../common/pdmHelpers';
import { bomUrl } from '../common/pdmLinks';
import { usePdmDraftSave } from '../common/usePdmDraftSave';
import { usePdmReadDenial } from '../common/usePdmReadDenial';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { usePdmPagedList } from '../common/usePdmPagedList';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { PdmOwnerChange } from '../common/PdmOwnerChange';
import { PdmOutdatedNote, PdmReadError, useSavedUnread } from './PdmReadError';
import { PartAttachmentsSection, usePartAttachmentWrites } from './PartAttachmentsSection';

interface PartFormValue {
  name: string;
  description: string;
  unit: string;
}

const PART_SELECTION_KEYS = ['part', 'revision', 'q'] as const;

export const PdmPartsPage: React.FC = () => {
  const scopeState = usePdmScope();
  useResetSelectionOnUserSwitch(PART_SELECTION_KEYS);
  const denial = usePdmReadDenial(scopeState, PART_SELECTION_KEYS);

  return (
    <div className="space-y-6" data-testid="pdm-parts-page">
      <PdmScopeHeader
        scopeState={{ ...scopeState, reloadScopes: denial.reloadScopes }}
        title="품목 (Part)"
        description="품목 마스터와 개정(A.1, A.2, B.1)을 관리합니다. 편집은 소유자만, 결재·발행은 ECO를 통해서만 진행됩니다."
      />
      {denial.hidden ? null : denial.error ? (
        <ErrorBanner error={denial.error} />
      ) : scopeState.scope ? (
        <EcnDenial.Provider value={denial.deny}>
          <PartsWorkspace key={scopeState.scope.id} scope={scopeState.scope} />
        </EcnDenial.Provider>
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

const PartsWorkspace: React.FC<{ scope: PdmScope }> = ({ scope }) => {
  const locale = useCurrentLocale();
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scope, currentUser?.id), [scope, currentUser?.id]);

  const { hasUnsaved } = useUnsavedChanges();
  const partParam = searchParams.get('part');
  const revisionParam = searchParams.get('revision');
  const q = searchParams.get('q') ?? '';
  const [searchText, setSearchText] = useState(q);
  const [createOpen, setCreateOpen] = useState(false);
  const [createdNotice, setCreatedNotice] = useState<string | null>(null);

  useEffect(() => {
    setSearchText(q);
  }, [q]);
  useEffect(() => {
    setCreateOpen(false);
  }, [sessionEpoch]);
  useEffect(() => {
    setCreatedNotice(null);
  }, [sessionEpoch, partParam, revisionParam, q]);

  const { query: listQuery, paging } = usePdmPagedList<Part>({
    scopeId: scope.id,
    listId: `parts:${q}`,
    load: (page, ctx) => pdmApi.listPartsPage(scope.id, q, page, ctx),
  });
  useReloadListBehindScope(scope, listQuery);
  useEcnReadAccess(listQuery.error);
  const parts = listQuery.data?.items ?? [];

  const updateParams = (change: (next: URLSearchParams) => void) => {
    const next = new URLSearchParams(searchParams);
    change(next);
    setSearchParams(next);
  };

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    updateParams((next) => {
      const value = searchText.trim();
      if (value) next.set('q', value);
      else next.delete('q');
    });
  };

  const selectPart = (partId: string) => {
    updateParams((next) => {
      next.set('part', partId);
      next.delete('revision');
    });
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section tabIndex={-1} className="xl:col-span-4 border border-carbon-hairline bg-carbon-canvas min-w-0 focus-visible:outline-2 focus-visible:outline-carbon-focus" aria-label="품목 목록">
        <div className="p-3 border-b border-carbon-hairline bg-carbon-surface-1 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-carbon-ink">품목 목록</h2>
            <Button
              variant="primary"
              size="sm"
              data-testid="pdm-open-create-part-btn"
              disabled={!permissions.canEdit || listQuery.status !== 'ready'}
              disabledReason={
                !permissions.canEdit
                  ? 'EDITOR 또는 MANAGER만 품목을 만들 수 있습니다.'
                  : '목록을 불러온 뒤 만들 수 있습니다.'
              }
              onClick={() => {
                setCreatedNotice(null);
                setCreateOpen(true);
              }}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              새 품목
            </Button>
          </div>
          <form onSubmit={submitSearch} className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-carbon-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <label htmlFor="pdm-part-search" className="sr-only">
                품번·이름 검색
              </label>
              <input
                id="pdm-part-search"
                data-testid="pdm-part-search-input"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                className="w-full bg-carbon-canvas border border-carbon-hairline pl-8 pr-2 py-1.5 text-xs text-carbon-ink"
                placeholder="품번·이름 검색"
              />
            </div>
            <Button variant="tertiary" size="sm" type="submit" data-testid="pdm-part-search-btn">
              검색
            </Button>
          </form>
          {!permissions.canEdit && (
            <p className="text-[11px] text-carbon-ink-muted" data-testid="pdm-part-readonly-note">
              현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. 품목 생성·편집은 EDITOR·MANAGER만 할 수 있습니다.
            </p>
          )}
        </div>

        {createdNotice && (
          <div
            role="status"
            aria-live="polite"
            data-testid="pdm-part-created-notice"
            className="mx-3 mt-3 flex items-start justify-between gap-2 border border-carbon-hairline border-l-4 border-l-carbon-accent bg-carbon-selected px-3 py-2 text-xs text-carbon-ink"
          >
            <span>{createdNotice}</span>
            <button
              type="button"
              onClick={() => setCreatedNotice(null)}
              className="shrink-0 text-carbon-accent hover:underline"
              aria-label="생성 안내 닫기"
            >
              닫기
            </button>
          </div>
        )}

        <PdmListError query={listQuery} />
        <PdmOutdatedNote query={listQuery} locale={locale} className="px-3 pb-3" />

        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="품목 목록을 불러오는 중입니다..." />
          </div>
        ) : listQuery.data === null ? null : parts.length === 0 ? (
          <div className="p-3">
            <EmptyState
              title={q ? '검색 결과가 없습니다.' : '등록된 품목이 없습니다.'}
              description={q ? '다른 검색어로 다시 찾아보세요.' : '새 품목으로 A.1 초안을 만드세요.'}
            />
          </div>
        ) : (
          <ul className="divide-y divide-carbon-hairline" data-testid="pdm-part-list">
            {parts.map((part) => {
              const selected = part.id === partParam;
              return (
                <li key={part.id}>
                  <button
                    type="button"
                    data-testid={`pdm-part-row-${part.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => selectPart(part.id)}
                    className={`w-full text-left p-3 space-y-1 transition-colors ${
                      selected ? 'bg-carbon-selected border-l-4 border-l-carbon-accent' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{part.number}</span>
                      <PdmRevisionBadge revision={part.revision} />
                    </div>
                    <p className="text-xs text-carbon-ink">{part.name}</p>
                    <p className="text-[11px] text-carbon-ink-muted">
                      단위 {part.unit} · 소유자 {userDisplayName(part.ownerId)}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <PdmListPager paging={paging} selectedHidden={partParam !== null && !parts.some((item) => item.id === partParam)} />
      </section>

      <section className="xl:col-span-8 border border-carbon-hairline bg-carbon-canvas p-4 min-w-0" aria-label="품목 상세">
        {partParam ? (
          <PartDetailPanel
            scoped={scope}
            partId={partParam}
            revisionParam={revisionParam}
            listQuery={listQuery}
            onSelectPart={selectPart}
          />
        ) : (
          <EmptyState
            title="품목을 선택하세요."
            description="왼쪽 목록에서 품목을 선택하면 개정 이력·편집·역조회를 볼 수 있습니다."
          />
        )}
      </section>

      <CreatePartModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        scope={scope}
        listQuery={listQuery}
        onCreated={(part) => {
          setCreateOpen(false);
          if (!hasUnsaved()) {
            setCreatedNotice(null);
            updateParams((next) => {
              next.set('part', part.id);
              next.delete('revision');
              next.delete('q');
            });
          } else {
            setCreatedNotice('새 품목을 만들었습니다. 저장하지 않은 초안이 있어 현재 화면을 유지합니다.');
          }
          void listQuery.reload();
        }}
      />
    </div>
  );
};

const CreatePartModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<Part>>>;
  onCreated: (part: Part) => void;
}> = ({ open, onClose, scope, listQuery, onCreated }) => {
  const baseVersion = listQuery.data?.scopeVersion ?? null;
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [unit, setUnit] = useState('EA');
  const [formError, setFormError] = useState<string | null>(null);
  const create = useScopedMutation<PartCreate, PdmWriteResponse<Part>>({
    scopeId: scope.id,
    targetId: 'part-create',
    send: (payload, version, ctx) => pdmApi.createPart(scope.id, payload, version, ctx),
  });

  useEffect(() => {
    if (!open) {
      setFormError(null);
      create.clearError();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /** 입력은 그대로 두고 오류를 지운 뒤 If-Match로 보낼 목록 버전을 새로 받는다. 만들기는 다시 보내지 않는다. */
  const reloadLatest = () => {
    create.clearError();
    void listQuery.reload();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (baseVersion === null) {
      setFormError('목록을 불러온 뒤 다시 시도하세요.');
      return;
    }
    const numberError = validateRequiredText(number, '품번', 64);
    const nameError = validateRequiredText(name, '품목 이름', 200);
    const unitError = validateRequiredText(unit, '단위', 16);
    if (numberError || nameError || unitError) {
      setFormError(numberError ?? nameError ?? unitError);
      return;
    }
    const outcome = await create.run(
      {
        number: number.trim(),
        name: name.trim(),
        description: description.trim() || null,
        unit: unit.trim(),
      },
      baseVersion,
    );
    if (outcome.kind === 'applied') {
      setNumber('');
      setName('');
      setDescription('');
      setUnit('EA');
      onCreated(outcome.result.result);
    }
  };

  return (
    <Modal open={open} title="새 품목" subtitle={scope.name} onClose={onClose} testId="pdm-create-part-modal">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <ErrorBanner error={toDisplayError(create.error)} onReload={reloadLatest} />
        <PdmReadError query={listQuery} />
        {formError && (
          <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-create-part-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-part-number-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            품번
          </label>
          <input
            id="pdm-part-number-input"
            data-testid="pdm-part-number-input"
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            className="carbon-input font-mono-num"
            placeholder="예: P-1001"
            autoComplete="off"
          />
          <AutoNumberButton
            target="PART"
            scopeId={scope.id}
            value={number}
            onNumber={setNumber}
            testId="pdm-part-auto-number"
          />
          <p className="text-[11px] text-carbon-ink-muted mt-1">범위 안에서 유일하며 영문 대문자·숫자로 정규화됩니다.</p>
        </div>
        <div>
          <label htmlFor="pdm-part-name-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            이름
          </label>
          <input
            id="pdm-part-name-input"
            data-testid="pdm-part-name-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="carbon-input"
            placeholder="예: 구동 플레이트"
            autoComplete="off"
          />
        </div>
        <div>
          <label htmlFor="pdm-part-description-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            설명 (선택)
          </label>
          <textarea
            id="pdm-part-description-input"
            data-testid="pdm-part-description-input"
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="carbon-input"
          />
        </div>
        <div>
          <label htmlFor="pdm-part-unit-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            단위
          </label>
          <input
            id="pdm-part-unit-input"
            data-testid="pdm-part-unit-input"
            value={unit}
            onChange={(e) => setUnit(e.target.value)}
            onKeyDown={(e) => {
              // 추천 단위를 다시 부르는 단추에서 누른 채 옮겨 온 Enter로 품목을 만들지 않는다.
              if (e.key === 'Enter' && e.repeat) e.preventDefault();
            }}
            className="carbon-input"
            placeholder="EA"
            autoComplete="off"
          />
          <UnitSuggestions scopeId={scope.id} unit={unit} onSelect={setUnit} />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            type="submit"
            disabled={create.pending || listQuery.status === 'refreshing'}
            data-testid="pdm-create-part-submit"
          >
            {create.pending ? '만드는 중...' : '품목 만들기'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

/** 새 품목 창이 닫히면 조회도 함께 사라진다. 선택할 때만 직접 입력한 값을 바꾼다. */
const UnitSuggestions: React.FC<{
  scopeId: string;
  unit: string;
  onSelect: (code: string) => void;
}> = ({ scopeId, unit, onSelect }) => {
  const locale = useCurrentLocale();
  const query = useScopedQuery({
    scopeId,
    targetId: 'UNIT_OF_MEASURE',
    load: (ctx) => codesApi.active('UNIT_OF_MEASURE', ctx),
  });
  const items = query.data?.items.filter((item) => item.active && item.code.length <= 16) ?? [];
  if (!items.length) {
    return (
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <p role="status" className="text-xs text-carbon-ink-muted">
          {query.status === 'loading'
            ? '추천 단위를 불러오는 중입니다. 직접 입력할 수도 있습니다.'
            : query.status === 'error'
              ? '추천 단위를 불러오지 못했습니다. 단위를 직접 입력하세요.'
              : '추천 단위가 없습니다. 단위를 직접 입력하세요.'}
        </p>
        {query.status === 'error' && (
          <Button
            variant="ghost"
            size="sm"
            data-testid="pdm-part-unit-retry"
            onClick={() => {
              // 단추는 누르면 사라진다. 직접 입력할 수 있는 단위 칸으로 초점을 옮긴다.
              document.getElementById('pdm-part-unit-input')?.focus();
              void query.reload();
            }}
          >
            추천 단위 다시 불러오기
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="mt-2 flex items-center gap-2">
      <label htmlFor="pdm-unit-suggestions" className="shrink-0 text-xs text-carbon-ink-muted">추천 단위</label>
      <select
        id="pdm-unit-suggestions"
        className="carbon-input min-w-0"
        value={items.some((item) => item.code === unit) ? unit : ''}
        onChange={(e) => onSelect(e.target.value)}
        onKeyDown={(e) => {
          // 추천을 확정하는 Enter가 품목 생성까지 실행하지 않게 한다.
          if (e.key === 'Enter') e.preventDefault();
        }}
      >
        <option value="" disabled>목록에서 선택 (선택 사항)</option>
        {items.map((item) => (
          <option key={item.code} value={item.code}>{item.code} · {localizedName(item, locale) || item.code}</option>
        ))}
      </select>
    </div>
  );
};

const PartDetailPanel: React.FC<{
  scoped: PdmScope;
  partId: string;
  revisionParam: string | null;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<Part>>>;
  onSelectPart: (partId: string) => void;
}> = ({ scoped, partId, revisionParam, listQuery, onSelectPart }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const { hasUnsaved } = useUnsavedChanges();
  const targetId = `part:${partId}:${revisionParam ?? 'latest'}`;
  const [revisionModal, setRevisionModal] = useState<RevisionChange | null>(null);
  /** 개정 창을 열 때의 최신 개정. 다시 읽은 뒤 달라졌으면 이미 다른 개정이 생긴 것이다. */
  const [revisionBaseId, setRevisionBaseId] = useState<string | null>(null);
  /** 개정 창을 열 때의 기준 개정 라벨. 충돌 재조회로 최신 개정이 바뀌어도 부제목이 덮이지 않게 고정한다. */
  const [revisionBaseLabel, setRevisionBaseLabel] = useState<string | null>(null);
  const [revisionNote, setRevisionNote] = useState('');
  const [whereUsedOpen, setWhereUsedOpen] = useState(false);
  const [whereUsedUsage, setWhereUsedUsage] = useState<BomUsageFilter>('EBOM');

  useEffect(() => {
    setRevisionModal(null);
    setRevisionBaseLabel(null);
    setRevisionNote('');
  }, [scoped.id, partId, revisionParam, sessionEpoch]);

  const detailQuery = useScopedQuery<PdmItemResponse<Part>>({
    scopeId: scoped.id,
    targetId,
    load: (ctx) => pdmApi.getPart(scoped.id, partId, revisionParam, ctx),
  });
  const revisionsQuery = useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scoped.id,
    targetId: `part-revisions:${partId}`,
    load: (ctx) => pdmApi.listPartRevisions(scoped.id, partId, ctx),
  });
  const whereUsedQuery = useScopedQuery<PdmItemsResponse<WhereUsedPath>>({
    scopeId: scoped.id,
    targetId: `where-used:${partId}:${revisionParam ?? 'latest'}:${whereUsedUsage}`,
    enabled: whereUsedOpen,
    load: (ctx) => pdmApi.listWhereUsed(scoped.id, partId, revisionParam, ctx, whereUsedUsage),
  });

  useEcnReadAccess(detailQuery.error);
  useEcnReadAccess(revisionsQuery.error);
  useEcnReadAccess(whereUsedQuery.error);

  const item = detailQuery.data?.item ?? null;
  const { savedUnread, watchSaved } = useSavedUnread(
    JSON.stringify([sessionEpoch, scoped.id, partId]),
    detailQuery.data?.scopeVersion,
  );
  const isLatest = item ? item.revision.revisionId === item.latestRevisionId : false;
  const lockedReason = revisionLockedReason(permissions, item);
  const editable = lockedReason === null;

  /** 다른 대상으로 옮긴 뒤 앞선 쓰기가 저장됐다. 범위 버전이 올랐으므로 지금 화면을 새로 읽는다. */
  const onLateScopeChange = () => {
    void detailQuery.reload();
    void revisionsQuery.reload();
    void listQuery.reload();
  };
  const attachmentWrites = usePartAttachmentWrites({
    scopeId: scoped.id,
    partId,
    revisionId: item?.revision.revisionId ?? '',
    watchSaved,
    onLateScopeChange,
  });

  const editor = usePdmDraftSave<Part, PartFormValue, PartPut>({
    scopeId: scoped.id,
    targetId,
    detailQuery,
    editable,
    toValue: (part) => ({ name: part.name, description: part.description ?? '', unit: part.unit }),
    validate: (value) =>
      validateRequiredText(value.name, '이름', 200) ??
      validateRequiredText(value.unit, '단위', 16) ??
      (value.description.length > 2000 ? '설명은 2000자 이하여야 합니다.' : null),
    toPayload: (value) => ({
      name: value.name.trim(),
      description: value.description.trim() || null,
      unit: value.unit.trim(),
    }),
    send: (payload, version, ctx) => watchSaved(pdmApi.putPart(scoped.id, partId, payload, version, ctx)),
    reloadAfterSave: async () => {
      await detailQuery.reload();
      await revisionsQuery.reload();
      await listQuery.reload();
    },
    onLateScopeChange: () => {
      void detailQuery.reload();
      void listQuery.reload();
    },
  });
  const { draft, conflict } = editor;

  const showRevision = (revisionId: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (revisionId) next.set('revision', revisionId);
    else next.delete('revision');
    setSearchParams(next);
  };

  const revisionMutation = useScopedMutation<PdmRevisionCreate, PdmWriteResponse<Part>>({
    scopeId: scoped.id,
    targetId: `part-revision:${partId}`,
    send: (payload, version, ctx) => watchSaved(pdmApi.createPartRevision(scoped.id, partId, payload, version, ctx)),
    onLateScopeChange,
  });
  const canIterate = editable && isLatest && item?.revision.state === 'IN_WORK';
  const canRevise = !!item && permissions.canEditDraft(item.ownerId) && isLatest && item.revision.state === 'RELEASED';
  const revisionBlocked =
    revisionModal !== null &&
    (item?.revision.revisionId !== revisionBaseId || !(revisionModal === 'NEW_REVISION' ? canRevise : canIterate));

  const openRevisionModal = (change: RevisionChange) => {
    if (isStaleVersion(revisionMutation.error)) revisionMutation.clearError();
    setRevisionBaseId(item?.revision.revisionId ?? null);
    setRevisionBaseLabel(
      item ? `${item.number} ${formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration)}` : null,
    );
    setRevisionNote('');
    setRevisionModal(change);
  };

  // 만들기 단추는 보내고 다시 읽는 동안 잠겨 초점을 잃는다. 만들지 못하면 같은 창의 오류로 옮긴다. 버전 충돌이면 다시 읽은 뒤에 옮긴다.
  // 만들기 단추로 되돌리지 않아 길게 누른 Enter가 확인 없이 다시 보내지 않는다.
  const revisionErrorRef = useRef<HTMLDivElement | null>(null);
  const revisionPressedRef = useRef(false);
  const [revisionRefused, setRevisionRefused] = useState(false);

  useEffect(() => {
    // 창을 닫았거나 대상이 바뀐 뒤에는 이전 누름을 적용하지 않는다.
    revisionPressedRef.current = false;
    setRevisionRefused(false);
  }, [revisionModal, scoped.id, partId, revisionParam, sessionEpoch]);

  const detailReading = detailQuery.status === 'loading' || detailQuery.status === 'refreshing';
  useEffect(() => {
    if (!revisionRefused || revisionMutation.pending || detailReading) return;
    setRevisionRefused(false);
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches(':disabled')) return;
    revisionErrorRef.current?.focus();
  }, [revisionRefused, revisionMutation.pending, detailReading]);

  const detailError = detailQuery.error;
  const fixedNotFound =
    !!revisionParam &&
    detailError instanceof ApiError &&
    detailError.status === 404;

  return (
    <div className="space-y-4" data-testid="pdm-part-detail">
      {detailQuery.status === 'loading' ? (
        <LoadingState label="품목 상세를 불러오는 중입니다..." />
      ) : detailQuery.data && item ? (
        <>
          <PdmReadError query={detailQuery} saved={savedUnread} />
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{item.number}</span>
                <PdmRevisionBadge revision={item.revision} />
                {!isLatest && <StatusBadge tone="neutral" label="과거 개정" />}
              </div>
              <h2 className="text-lg font-semibold text-carbon-ink mt-1">{item.name}</h2>
              <p className="text-xs text-carbon-ink-muted mt-1">
                소유자 {userDisplayName(item.ownerId)} · 단위 <span className="font-mono-num">{item.unit}</span> · 개정 시작{' '}
                <span className="font-mono-num">{formatUtcDateTime(item.revision.createdAt)}</span>
              </p>
              {item.description && <p className="text-sm text-carbon-ink mt-2 whitespace-pre-wrap">{item.description}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="tertiary"
                size="sm"
                data-testid="pdm-part-edit-refresh-btn"
                onClick={() => void detailQuery.reload()}
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                다시 조회
              </Button>
              <PdmOwnerChange
                scoped={scoped}
                entityType="PART"
                entityId={partId}
                ownerId={item.ownerId}
                version={detailQuery.data.scopeVersion}
                disabledReason={draft.dirty ? '저장하지 않은 초안을 먼저 저장하거나 버리세요.' : undefined}
                onChanged={async () => {
                  await detailQuery.reload();
                  await listQuery.reload();
                }}
                watchAnswer={watchSaved}
                onLateScopeChange={onLateScopeChange}
              />
              {canIterate && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-part-new-iteration-btn"
                  disabled={!!draft.dirty || !!conflict || editor.pending || revisionMutation.pending}
                  disabledReason={draft.dirty ? '저장하지 않은 초안을 먼저 저장하거나 버리세요.' : undefined}
                  onClick={() => openRevisionModal('NEW_ITERATION')}
                >
                  <History className="w-3.5 h-3.5" aria-hidden="true" />
                  새 반복
                </Button>
              )}
              {canRevise && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-part-new-revision-btn"
                  disabled={!!draft.dirty || !!conflict || editor.pending || revisionMutation.pending}
                  disabledReason={draft.dirty ? '저장하지 않은 초안을 먼저 저장하거나 버리세요.' : undefined}
                  onClick={() => openRevisionModal('NEW_REVISION')}
                >
                  <History className="w-3.5 h-3.5" aria-hidden="true" />
                  새 개정
                </Button>
              )}
            </div>
          </div>

          {lockedReason && (
            <p
              className="border border-carbon-hairline border-l-4 border-l-carbon-hairline-control bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink"
              data-testid="pdm-part-readonly-reason"
            >
              읽기 전용 — {PDM_READONLY_REASON_LABELS[lockedReason] ?? lockedReason}
              {lockedReason === 'ROLE' && ` (현재 역할: ${permissions.role ?? '비멤버'})`}
            </p>
          )}

          {editable && draft.value && draft.baseVersion !== null && (
            <form
              className="border border-carbon-hairline p-3 space-y-3 bg-carbon-surface-subtle"
              onSubmit={(e) => {
                e.preventDefault();
                void editor.submit();
              }}
              data-testid="pdm-part-edit-form"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-carbon-ink">초안 편집</h3>
                <div className="flex items-center gap-2 text-xs text-carbon-ink-muted" role="status" aria-live="polite">
                  {draft.dirty && <span data-testid="pdm-part-dirty-indicator">수정됨</span>}
                  {editor.pending && <span data-testid="pdm-part-saving-indicator">저장 중...</span>}
                  <span className="font-mono-num">기준 v{draft.baseVersion}</span>
                </div>
              </div>

              <PdmDraftAlerts editor={editor} detailQuery={detailQuery} />

              <div>
                <label htmlFor="pdm-part-edit-name" className="block text-xs font-semibold text-carbon-ink mb-1">
                  이름
                </label>
                <input
                  id="pdm-part-edit-name"
                  data-testid="pdm-part-edit-name"
                  value={draft.value.name}
                  onChange={(e) => {
                    const value = e.target.value;
                    draft.edit((cur) => ({ ...cur, name: value }));
                  }}
                  className="carbon-input"
                />
              </div>
              <div>
                <label htmlFor="pdm-part-edit-description" className="block text-xs font-semibold text-carbon-ink mb-1">
                  설명
                </label>
                <textarea
                  id="pdm-part-edit-description"
                  data-testid="pdm-part-edit-description"
                  rows={2}
                  value={draft.value.description}
                  onChange={(e) => {
                    const value = e.target.value;
                    draft.edit((cur) => ({ ...cur, description: value }));
                  }}
                  className="carbon-input"
                />
              </div>
              <div>
                <label htmlFor="pdm-part-edit-unit" className="block text-xs font-semibold text-carbon-ink mb-1">
                  단위
                </label>
                <input
                  id="pdm-part-edit-unit"
                  data-testid="pdm-part-edit-unit"
                  value={draft.value.unit}
                  onChange={(e) => {
                    const value = e.target.value;
                    draft.edit((cur) => ({ ...cur, unit: value }));
                  }}
                  className="carbon-input"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  type="submit"
                  data-testid="pdm-part-save-btn"
                  disabled={!draft.dirty || editor.pending || !!conflict}
                  disabledReason={
                    conflict
                      ? '충돌을 먼저 해결하세요.'
                      : !draft.dirty
                        ? '변경된 내용이 없습니다.'
                        : undefined
                  }
                >
                  {editor.pending ? '저장 중...' : '저장'}
                </Button>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-part-discard-btn"
                  disabled={!draft.dirty || editor.pending}
                  onClick={() => editor.setDiscardOpen(true)}
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  변경 버리기
                </Button>
              </div>
            </form>
          )}

          <PartAttachmentsSection
            scopeId={scoped.id}
            partId={partId}
            revisionId={item.revision.revisionId}
            parentVersion={detailQuery.data.scopeVersion}
            writable={editable}
            writes={attachmentWrites}
            blockedReason={
              draft.dirty || conflict
                ? '저장하지 않은 초안을 먼저 저장하거나 버리세요.'
                : editor.pending || revisionMutation.pending
                  ? '다른 저장이 끝난 뒤 다시 시도하세요.'
                  : null
            }
            onChanged={async () => {
              await detailQuery.reload();
              await listQuery.reload();
            }}
          />

          <section className="space-y-2" aria-label="개정 이력">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-carbon-ink">개정 이력</h3>
              {revisionParam && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-part-show-latest-btn"
                  onClick={() => showRevision(null)}
                >
                  최신 개정 보기
                </Button>
              )}
            </div>
            <PdmReadError query={revisionsQuery} />
            {revisionsQuery.status === 'loading' ? (
              <LoadingState label="개정 이력을 불러오는 중입니다..." />
            ) : !revisionsQuery.data ? null : revisionsQuery.data.items.length === 0 ? (
              <EmptyState title="개정 이력이 없습니다." />
            ) : (
              <ul className="divide-y divide-carbon-hairline border border-carbon-hairline" data-testid="pdm-part-revisions-list">
                {revisionsQuery.data.items.map((rev) => {
                  const isCurrent = rev.revisionId === item.revision.revisionId;
                  const isLatestRev = rev.revisionId === item.latestRevisionId;
                  return (
                    <li key={rev.revisionId} className={`p-2.5 flex flex-wrap items-center justify-between gap-2 ${isCurrent ? 'bg-carbon-selected' : ''}`}>
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num text-xs font-semibold">
                            {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)}
                          </span>
                          <StatusBadge tone={lifecycleTone(rev.state)} label={LIFECYCLE_LABELS[rev.state]} />
                          {isLatestRev && <span className="text-[11px] text-carbon-ink-muted">최신</span>}
                        </div>
                        <p className="text-[11px] text-carbon-ink-muted">
                          {formatUtcDateTime(rev.createdAt)}
                          {rev.note ? ` · ${rev.note}` : ''}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid={`pdm-part-rev-${rev.revisionId}`}
                        onClick={() => showRevision(isLatestRev ? null : rev.revisionId)}
                      >
                        {isLatestRev ? '최신으로 보기' : '이 개정 보기'}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="space-y-2" aria-label="역조회">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-carbon-ink">역조회 (Where-used)</h3>
                <p className="text-[11px] text-carbon-ink-muted">
                  {revisionParam ? '선택한 고정 개정' : '최신 개정'}을 사용하는 상위 BOM 경로를 찾습니다.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <label htmlFor="pdm-part-where-used-usage" className="text-[11px] text-carbon-ink-muted">
                  BOM 용도
                </label>
                <select
                  id="pdm-part-where-used-usage"
                  data-testid="pdm-part-where-used-usage"
                  value={whereUsedUsage}
                  onChange={(e) => setWhereUsedUsage(e.target.value as BomUsageFilter)}
                  className="h-8 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
                >
                  <option value="EBOM">EBOM</option>
                  <option value="MBOM">MBOM</option>
                  <option value="ALL">모두</option>
                </select>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-part-where-used-btn"
                  onClick={() => {
                    if (whereUsedOpen) void whereUsedQuery.reload();
                    else setWhereUsedOpen(true);
                  }}
                >
                  {whereUsedOpen ? '다시 조회' : '역조회'}
                </Button>
              </div>
            </div>
            {whereUsedOpen && (
              <div className="space-y-2" data-testid="pdm-where-used-panel">
                <PdmReadError query={whereUsedQuery} />
                {whereUsedQuery.status === 'loading' ? (
                  <LoadingState label="역조회 경로를 찾는 중입니다..." />
                ) : !whereUsedQuery.data ? null : whereUsedQuery.data.items.length === 0 ? (
                  <EmptyState
                    title={
                      whereUsedUsage === 'MBOM' ? '이 품목을 사용하는 MBOM이 없습니다.' : '이 품목을 사용하는 BOM이 없습니다.'
                    }
                  />
                ) : (
                  <ol className="space-y-2">
                    {whereUsedQuery.data.items.map((path, index) => (
                      <li
                        key={path.steps.map((s) => `${s.bomRevisionId}:${s.lineKey}`).join('>')}
                        data-testid={`pdm-where-used-path-${index}`}
                        className="border border-carbon-hairline p-2.5 text-xs space-y-1.5"
                      >
                        <p className="text-[11px] text-carbon-ink-muted">경로 {index + 1}</p>
                        <ol className="space-y-1">
                          {path.steps.map((step, stepIndex) => (
                            <li key={`${step.bomId}:${step.lineKey}`} className="flex flex-wrap items-center gap-2">
                              <span className="font-mono-num text-carbon-ink-muted">{stepIndex + 1}.</span>
                              <Link
                                to={bomUrl(scoped.id, step.bomId, step.bomRevisionId)}
                                className="text-carbon-accent hover:underline font-mono-num"
                                data-testid={`pdm-where-used-link-${index}-${stepIndex}`}
                              >
                                {step.rootPartNumber} {formatPdmRevisionLabel(step.revisionLabel, step.iteration)}
                              </Link>
                              <StatusBadge tone={lifecycleTone(step.state)} label={LIFECYCLE_LABELS[step.state]} />
                              <span className="text-carbon-ink-muted">{step.usage}</span>
                              <span className="text-carbon-ink-muted">
                                수량 <span className="font-mono-num">{step.quantity}</span> · 라인{' '}
                                <span className="font-mono-num">{step.lineKey.slice(0, 8)}</span>
                              </span>
                            </li>
                          ))}
                        </ol>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}
          </section>
        </>
      ) : (
        <div className="space-y-3">
          <PdmReadError query={detailQuery} saved={savedUnread} />
          {fixedNotFound && (
            <p
              role="alert"
              data-testid="pdm-part-fixed-revision-error"
              className="border border-carbon-error bg-carbon-canvas p-3 text-sm text-carbon-ink"
            >
              요청한 고정 개정을 찾을 수 없습니다. 최신 개정으로 대체하지 않습니다.
              {revisionParam && <span className="block text-xs text-carbon-ink-muted mt-1 font-mono-num">revisionId: {revisionParam}</span>}
            </p>
          )}
          <Button variant="tertiary" size="sm" data-testid="pdm-part-show-latest-action" onClick={() => onSelectPart(partId)}>
            최신 개정 보기
          </Button>
        </div>
      )}

      <PdmDiscardDraftModal editor={editor} testIdPrefix="pdm-part">
        저장하지 않은 초안을 버리고 최신 서버 내용으로 되돌립니다.
      </PdmDiscardDraftModal>

      <Modal
        open={revisionModal !== null}
        title={revisionModal === 'NEW_REVISION' ? '새 개정 만들기' : '새 반복 만들기'}
        subtitle={revisionBaseLabel ?? undefined}
        onClose={() => setRevisionModal(null)}
        testId="pdm-part-revision-modal"
      >
        {revisionModal && item && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
            }}
          >
            {!!revisionMutation.error && (
              <div ref={revisionErrorRef} tabIndex={-1} className="focus-visible:outline-2 focus-visible:outline-carbon-focus">
                <ErrorBanner error={toDisplayError(revisionMutation.error)} />
              </div>
            )}
            {revisionBlocked && (
              <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-part-revision-blocked">
                그 사이 품목의 개정이나 상태가 바뀌어(현재{' '}
                {formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration)}) 이 창에서는 만들 수
                없습니다. 창을 닫고 지금 상태를 확인하세요.
              </p>
            )}
            <p className="text-xs text-carbon-ink-muted">
              {revisionModal === 'NEW_REVISION'
                ? '발행된 개정 다음 번호(B.1 등)를 만들고 속성을 복사합니다.'
                : '작성 중인 최신 개정의 다음 반복(A.2 등)을 만들고 속성을 복사합니다.'}
            </p>
            <div>
              <label htmlFor="pdm-part-revision-note" className="block text-xs font-semibold text-carbon-ink mb-1">
                메모 (선택)
              </label>
              <textarea
                id="pdm-part-revision-note"
                data-testid="pdm-part-revision-note"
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
                disabled={revisionMutation.pending || detailQuery.status === 'refreshing' || revisionBlocked}
                data-testid="pdm-part-revision-confirm"
                onClick={async (e) => {
                  revisionPressedRef.current = document.activeElement === e.currentTarget;
                  const outcome = await revisionMutation.run(
                    { change: revisionModal, note: revisionNote.trim() || null },
                    detailQuery.data?.scopeVersion ?? 0,
                  );
                  if (outcome.kind === 'applied') {
                    setRevisionModal(null);
                    setRevisionNote('');
                    if (revisionParam && !hasUnsaved()) showRevision(null);
                    await detailQuery.reload();
                    await revisionsQuery.reload();
                    await listQuery.reload();
                  } else if (outcome.kind === 'failed') {
                    if (revisionPressedRef.current) setRevisionRefused(true);
                    if (!isStaleVersion(outcome.error)) return;
                    await detailQuery.reload();
                    await revisionsQuery.reload();
                    await listQuery.reload();
                  }
                }}
              >
                {revisionMutation.pending ? '만드는 중...' : '만들기'}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {revisionsQuery.data && (
        <span className="sr-only" data-testid="pdm-part-revision-options">
          {revisionsQuery.data.items
            .map((r) => formatPdmRevisionLabel(r.revisionLabel, r.iteration))
            .join(',')}
        </span>
      )}
    </div>
  );
};

export default PdmPartsPage;
