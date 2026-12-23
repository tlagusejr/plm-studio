import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Search } from 'lucide-react';
import { LIFECYCLE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomCreate,
  BomDetail,
  BomSummary,
  Part,
  PdmItemsResponse,
  PdmScope,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedMutation, useScopedQuery } from '../../../hooks';
import type { BomViewProps } from '../contract/bomView';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmScopeHeader, useReloadListBehindScope } from '../common/PdmScopeHeader';
import { formatPdmRevisionLabel, toDisplayError, validateRequiredText } from '../common/pdmHelpers';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { BomContainer } from './BomContainer';

const BOM_SELECTION_KEYS = ['bom', 'bomRev'] as const;

function lifecycleTone(state: BomSummary['revision']['state']): BadgeTone {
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

export interface PdmBomBrowserProps {
  View: React.ComponentType<BomViewProps>;
}

/**
 * BOM 화면의 데이터·선택·명령 컨테이너. 표시 컴포넌트는 D의 `BomView`를 prop으로 주입받는다.
 * (실제 import는 PdmBomPage가 담당하며, 테스트는 테스트 전용 View를 넘긴다.)
 */
export const PdmBomBrowser: React.FC<PdmBomBrowserProps> = ({ View }) => {
  const scopeState = usePdmScope();
  const navigate = useNavigate();
  useResetSelectionOnUserSwitch(BOM_SELECTION_KEYS);

  return (
    <div className="space-y-6" data-testid="pdm-bom-page">
      <PdmScopeHeader
        scopeState={scopeState}
        title="BOM (자재 명세서)"
        description="다단계 EBOM 구조와 개정을 편집하고, 경로별 전개·역조회·개정 diff를 제공합니다. 하위 BOM은 고정된 루트 개정과 자품목 개정이 일치해야 합니다."
      />
      {scopeState.scope ? (
        <BomWorkspace
          key={scopeState.scope.id}
          scope={scopeState.scope}
          View={View}
          onOpenPart={(partId, revisionId) =>
            navigate(
              `/pdm/parts?scope=${encodeURIComponent(scopeState.scope!.id)}&part=${encodeURIComponent(partId)}&revision=${encodeURIComponent(revisionId)}`,
            )
          }
        />
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

const BomWorkspace: React.FC<{
  scope: PdmScope;
  View: React.ComponentType<BomViewProps>;
  onOpenPart: (partId: string, partRevisionId: string) => void;
}> = ({ scope, View, onOpenPart }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scope, currentUser?.id), [scope, currentUser?.id]);
  const bomParam = searchParams.get('bom');
  const bomRevParam = searchParams.get('bomRev');
  const [createOpen, setCreateOpen] = useState(false);
  const [filterText, setFilterText] = useState('');

  useEffect(() => setCreateOpen(false), [sessionEpoch]);

  const listQuery = useScopedQuery<PdmItemsResponse<BomSummary>>({
    scopeId: scope.id,
    targetId: 'boms:list',
    load: (ctx) => pdmApi.listBoms(scope.id, null, ctx),
  });
  useReloadListBehindScope(scope, listQuery);
  const boms = listQuery.data?.items ?? [];
  const visibleBoms = filterText.trim()
    ? boms.filter((bom) => {
        const q = filterText.trim().toLowerCase();
        return (
          bom.rootPartNumber.toLowerCase().includes(q) ||
          bom.rootPartName.toLowerCase().includes(q) ||
          bom.id.toLowerCase().includes(q)
        );
      })
    : boms;

  const selectBom = (bomId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('bom', bomId);
    next.delete('bomRev');
    setSearchParams(next);
  };

  const selectRevision = (bomId: string, revisionId: string | null) => {
    const next = new URLSearchParams(searchParams);
    next.set('bom', bomId);
    if (revisionId) next.set('bomRev', revisionId);
    else next.delete('bomRev');
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-[#e0e0e0] bg-white min-w-0" aria-label="BOM 목록">
        <div className="p-3 border-b border-[#e0e0e0] bg-[#f4f4f4] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[#161616]">BOM 목록</h2>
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
            <Search className="w-3.5 h-3.5 text-[#525252] absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <label htmlFor="pdm-bom-filter" className="sr-only">
              BOM 품번·이름 필터
            </label>
            <input
              id="pdm-bom-filter"
              data-testid="pdm-bom-filter-input"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              className="w-full bg-white border border-[#e0e0e0] pl-8 pr-2 py-1.5 text-xs"
              placeholder="목록 필터 (품번·이름)"
            />
          </div>
          {!permissions.canEdit && (
            <p className="text-[11px] text-[#525252]" data-testid="pdm-bom-readonly-note">
              현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. BOM 생성·편집은 EDITOR·MANAGER가 소유자일 때만 할 수 있습니다.
            </p>
          )}
        </div>

        <ErrorBanner error={toDisplayError(listQuery.error)} onReload={() => void listQuery.reload()} />

        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="BOM 목록을 불러오는 중입니다..." />
          </div>
        ) : visibleBoms.length === 0 ? (
          <div className="p-3">
            <EmptyState
              title={filterText.trim() ? '필터 결과가 없습니다.' : '등록된 BOM이 없습니다.'}
              description={filterText.trim() ? '다른 품번·이름으로 찾아보세요.' : '새 BOM으로 루트 품목과 EBOM을 만드세요.'}
            />
          </div>
        ) : (
          <ul className="divide-y divide-[#e0e0e0]" data-testid="pdm-bom-list">
            {visibleBoms.map((bom) => {
              const selected = bom.id === bomParam;
              return (
                <li key={bom.id}>
                  <button
                    type="button"
                    data-testid={`pdm-bom-row-${bom.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => selectBom(bom.id)}
                    className={`w-full text-left p-3 space-y-1 transition-colors ${
                      selected ? 'bg-[#edf5ff] border-l-4 border-l-[#0f62fe]' : 'bg-white hover:bg-[#f4f4f4]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-[#161616] break-all">
                        {bom.rootPartNumber}
                      </span>
                      <StatusBadge
                        tone={lifecycleTone(bom.revision.state)}
                        label={`${formatPdmRevisionLabel(bom.revision.revisionLabel, bom.revision.iteration)} · ${LIFECYCLE_LABELS[bom.revision.state]}`}
                      />
                    </div>
                    <p className="text-xs text-[#161616]">
                      {bom.rootPartName} · {bom.usage}
                    </p>
                    <p className="text-[11px] text-[#525252]">소유자 {userDisplayName(bom.ownerId)}</p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="xl:col-span-8 border border-[#e0e0e0] bg-white p-4 min-w-0" aria-label="BOM 상세">
        {bomParam ? (
          <BomContainer
            key={`${scope.id}:${bomParam}`}
            scoped={scope}
            bomId={bomParam}
            revisionId={bomRevParam}
            View={View}
            onSelectRevision={(nextRevision) => selectRevision(bomParam, nextRevision)}
            onListChanged={() => void listQuery.reload()}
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
          const next = new URLSearchParams(searchParams);
          next.set('bom', detail.id);
          next.delete('bomRev');
          setSearchParams(next);
          void listQuery.reload();
        }}
      />
    </div>
  );
};

const CreateBomModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<BomSummary>>>;
  onCreated: (detail: BomDetail) => void;
}> = ({ open, onClose, scope, listQuery, onCreated }) => {
  const baseVersion = listQuery.data?.scopeVersion ?? null;
  const [rootPartId, setRootPartId] = useState('');
  const [usage, setUsage] = useState<'EBOM' | 'MBOM'>('EBOM');
  const [formError, setFormError] = useState<string | null>(null);

  const partsQuery = useScopedQuery<PdmItemsResponse<Part>>({
    scopeId: scope.id,
    targetId: 'bom-create-parts',
    enabled: open,
    load: (ctx) => pdmApi.listParts(scope.id, '', ctx),
  });
  const create = useScopedMutation<BomCreate, PdmWriteResponse<BomDetail>>({
    scopeId: scope.id,
    targetId: 'bom-create',
    send: (payload, version, ctx) => pdmApi.createBom(scope.id, payload, version, ctx),
  });

  useEffect(() => {
    if (!open) {
      setFormError(null);
      setRootPartId('');
      setUsage('EBOM');
      create.clearError();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const parts = partsQuery.data?.items ?? [];
  const selectedPart = parts.find((part) => part.id === rootPartId) ?? null;

  /** 입력은 그대로 두고 오류를 지운 뒤 If-Match로 보낼 목록 버전을 새로 받는다. 만들기는 다시 보내지 않는다. */
  const reloadLatest = () => {
    create.clearError();
    void listQuery.reload();
    void partsQuery.reload();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (baseVersion === null) {
      setFormError('목록을 불러온 뒤 다시 시도하세요.');
      return;
    }
    if (!selectedPart) {
      setFormError(validateRequiredText('', '루트 품목', 36));
      return;
    }
    if (usage === 'MBOM') {
      setFormError('MBOM은 이번 범위에서 지원하지 않습니다. EBOM만 만들 수 있습니다.');
      return;
    }
    const outcome = await create.run(
      {
        rootPartId: selectedPart.id,
        rootPartRevisionId: selectedPart.revision.revisionId,
        usage: 'EBOM',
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
        <ErrorBanner
          error={toDisplayError(partsQuery.error || create.error || listQuery.error)}
          onReload={reloadLatest}
        />
        {formError && (
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-create-bom-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-bom-create-part" className="block text-xs font-semibold text-[#161616] mb-1">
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
            <p className="text-[11px] text-[#525252] mt-1">
              루트 개정{' '}
              <span className="font-mono-num">
                {formatPdmRevisionLabel(selectedPart.revision.revisionLabel, selectedPart.revision.iteration)}
              </span>
              으로 고정합니다. 같은 루트·용도의 BOM은 중복 생성할 수 없습니다.
            </p>
          )}
        </div>
        <div>
          <label htmlFor="pdm-bom-create-usage" className="block text-xs font-semibold text-[#161616] mb-1">
            용도
          </label>
          <select
            id="pdm-bom-create-usage"
            data-testid="pdm-bom-create-usage"
            value={usage}
            onChange={(e) => setUsage(e.target.value as 'EBOM' | 'MBOM')}
            className="carbon-input"
          >
            <option value="EBOM">EBOM</option>
            <option value="MBOM" disabled>
              MBOM (후속 범위 · 생성 불가)
            </option>
          </select>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            type="submit"
            disabled={create.pending || !selectedPart || baseVersion === null || listQuery.status === 'refreshing'}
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
