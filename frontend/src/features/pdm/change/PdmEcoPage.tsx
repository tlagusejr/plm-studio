import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckSquare, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { ECO_STATUS_LABELS, formatUtcDateTime, LIFECYCLE_LABELS, PDM_READONLY_REASON_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomUsage,
  Eco,
  EcoCreate,
  EcoItemInput,
  EcoPut,
  EcoRevisionRef,
  PdmItemsResponse,
  PdmScope,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery } from '../../../hooks';
import { AutoNumberButton } from '../common/AutoNumberButton';
import { PdmDiscardDraftModal, PdmDraftAlerts } from '../common/PdmDraftFeedback';
import { PdmSlicePager } from '../common/PdmListPager';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmReadError } from '../common/PdmReadError';
import { PdmScopeHeader } from '../common/PdmScopeHeader';
import { formatPdmRevisionLabel, isStaleVersion, toDisplayError, validateRequiredText } from '../common/pdmHelpers';
import { ecnUrl, ecrUrl } from '../common/pdmLinks';
import { usePdmDraftSave } from '../common/usePdmDraftSave';
import { usePdmSliceList } from '../common/usePdmSliceList';
import { usePdmReadDenial } from '../common/usePdmReadDenial';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { useSavedUnread } from '../common/useSavedUnread';
import { PdmOwnerChange } from '../common/PdmOwnerChange';
import { MissingFileNotice } from '../common/MissingFileNotice';
import { PdmRecoveryAction } from '../common/PdmRecoveryAction';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { ChangeSubmitModal } from './ChangeSubmitModal';
import { EcnDenial, useEcnReadAccess } from './ecnReadAccess';
import { EcoImpactPanel } from './EcoImpactPanel';
import { EcoTargetMbomWarnings, mbomTargetOf } from './MbomWarnings';
import { useChangeTargets, type ChangeEntityType } from './useChangeTargets';

function ecoTone(status: Eco['status']): BadgeTone {
  switch (status) {
    case 'DRAFT':
      return 'neutral';
    case 'IN_REVIEW':
      return 'warning';
    case 'RELEASED':
      return 'success';
    case 'CANCELLED':
      return 'neutral';
  }
}

const ECO_SELECTION_KEYS = ['eco'] as const;

/** 서버와 같은 길이 제한. */
const TITLE_MAX = 255;
const REASON_MAX = 1000;

function validateReason(raw: string): string | null {
  return raw.trim().length > REASON_MAX ? `변경 사유는 ${REASON_MAX}자 이하여야 합니다.` : null;
}

export const PdmEcoPage: React.FC = () => {
  const scopeState = usePdmScope();
  useResetSelectionOnUserSwitch(ECO_SELECTION_KEYS);
  const denial = usePdmReadDenial(scopeState, ECO_SELECTION_KEYS);

  return (
    <div className="space-y-6" data-testid="pdm-eco-page">
      <PdmScopeHeader
        scopeState={{ ...scopeState, reloadScopes: denial.reloadScopes }}
        title="설계 변경 (ECO)"
        description="ECO 초안에 변경 대상을 고정하고 공통 결재함으로 상신합니다. 최종 승인 때 대상 전체가 발행되고 ECN이 한 건 생성됩니다."
      />
      {denial.hidden ? null : denial.error ? (
        <ErrorBanner error={denial.error} />
      ) : scopeState.scope ? (
        <EcnDenial.Provider value={denial.deny}>
          <EcoWorkspace key={scopeState.scope.id} scope={scopeState.scope} />
        </EcnDenial.Provider>
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

const EcoWorkspace: React.FC<{ scope: PdmScope }> = ({ scope }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scope, currentUser?.id), [scope, currentUser?.id]);
  const { hasUnsaved } = useUnsavedChanges();
  const ecoParam = searchParams.get('eco');
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => setCreateOpen(false), [sessionEpoch]);

  const { query: listQuery, slicing } = usePdmSliceList<Eco>({
    scopeId: scope.id,
    listId: 'ecos',
    startAfter: (eco) => eco.number,
    load: (after, ctx) => pdmApi.listEcosAfter(scope.id, after, ctx),
  });
  useEcnReadAccess(listQuery.error);
  const ecos = listQuery.data?.items ?? [];

  const selectEco = (ecoId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('eco', ecoId);
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-carbon-hairline bg-carbon-canvas min-w-0" aria-label="ECO 목록">
        <div className="p-3 border-b border-carbon-hairline bg-carbon-surface-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-carbon-ink">ECO 목록</h2>
          <div className="flex items-center gap-2">
            <Button variant="tertiary" size="sm" data-testid="pdm-eco-list-refresh" onClick={() => void listQuery.reload()}>
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              새로고침
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="pdm-open-create-eco-btn"
              disabled={!permissions.canEdit || listQuery.status !== 'ready'}
              disabledReason={
                !permissions.canEdit
                  ? 'EDITOR 또는 MANAGER만 ECO를 만들 수 있습니다.'
                  : '목록을 불러온 뒤 만들 수 있습니다.'
              }
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              새 ECO
            </Button>
          </div>
        </div>
        {!permissions.canEdit && (
          <p className="p-3 text-[11px] text-carbon-ink-muted border-b border-carbon-hairline" data-testid="pdm-eco-readonly-note">
            현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. ECO 작성·상신은 EDITOR·MANAGER가 소유자일 때만 할 수 있습니다.
          </p>
        )}
        <PdmReadError query={listQuery} failed="ECO 목록을 불러오지 못했습니다." />
        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="ECO 목록을 불러오는 중입니다..." />
          </div>
        ) : listQuery.data === null ? null : ecos.length === 0 ? (
          <div className="p-3">
            <EmptyState title="등록된 ECO가 없습니다." description="새 ECO로 초안을 만들고 변경 대상을 추가하세요." />
          </div>
        ) : (
          <ul className="divide-y divide-carbon-hairline" data-testid="pdm-eco-list">
            {ecos.map((eco) => {
              const selected = eco.id === ecoParam;
              return (
                <li key={eco.id}>
                  <button
                    type="button"
                    data-testid={`pdm-eco-row-${eco.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => selectEco(eco.id)}
                    className={`w-full text-left p-3 space-y-1 transition-colors ${
                      selected ? 'bg-carbon-selected border-l-4 border-l-carbon-accent' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{eco.number}</span>
                      <StatusBadge tone={ecoTone(eco.status)} label={ECO_STATUS_LABELS[eco.status]} />
                    </div>
                    <p className="text-xs text-carbon-ink">{eco.title}</p>
                    <p className="text-[11px] text-carbon-ink-muted">
                      대상 {eco.items.length}건 · 소유자 {userDisplayName(eco.ownerId)}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <PdmSlicePager slicing={slicing} selectedHidden={ecoParam !== null && !ecos.some((eco) => eco.id === ecoParam)} />
      </section>

      <section className="xl:col-span-8 border border-carbon-hairline bg-carbon-canvas p-4 min-w-0" aria-label="ECO 상세">
        {ecoParam ? (
          <EcoDetailPanel scoped={scope} ecoId={ecoParam} listQuery={listQuery} />
        ) : (
          <EmptyState
            title="ECO를 선택하세요."
            description="왼쪽 목록에서 ECO를 선택하면 초안 편집·대상 구성·상신·ECN 연결을 볼 수 있습니다."
          />
        )}
      </section>

      <CreateEcoModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        scope={scope}
        baseVersion={listQuery.data?.scopeVersion ?? null}
        reloading={listQuery.status === 'refreshing'}
        onStale={() => void listQuery.reload()}
        onCreated={(eco) => {
          setCreateOpen(false);
          if (!hasUnsaved()) selectEco(eco.id);
          void listQuery.reload();
        }}
      />
    </div>
  );
};

const CreateEcoModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  baseVersion: number | null;
  reloading: boolean;
  onStale: () => void;
  onCreated: (eco: Eco) => void;
}> = ({ open, onClose, scope, baseVersion, reloading, onStale, onCreated }) => {
  const [number, setNumber] = useState('');
  const [title, setTitle] = useState('');
  const [reason, setReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const create = useScopedMutation<EcoCreate, PdmWriteResponse<Eco>>({
    scopeId: scope.id,
    targetId: 'eco-create',
    send: (payload, version, ctx) => pdmApi.createEco(scope.id, payload, version, ctx),
  });

  useEffect(() => {
    if (!open) {
      setFormError(null);
      create.clearError();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (reloading) return;
    if (baseVersion === null) {
      setFormError('목록을 불러온 뒤 다시 시도하세요.');
      return;
    }
    const numberError = validateRequiredText(number, 'ECO 번호', 60);
    const titleError = validateRequiredText(title, '제목', TITLE_MAX);
    const error = numberError ?? titleError ?? validateReason(reason);
    if (error) {
      setFormError(error);
      return;
    }
    const outcome = await create.run(
      { number: number.trim(), title: title.trim(), reason: reason.trim() || null },
      baseVersion,
    );
    if (outcome.kind === 'applied') {
      setNumber('');
      setTitle('');
      setReason('');
      onCreated(outcome.result.result);
    } else if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
      onStale();
    }
  };

  return (
    <Modal open={open} title="새 ECO" subtitle={scope.name} onClose={onClose} testId="pdm-create-eco-modal">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <ErrorBanner error={toDisplayError(create.error)} />
        {formError && (
          <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-create-eco-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-eco-number-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            ECO 번호
          </label>
          <input
            id="pdm-eco-number-input"
            data-testid="pdm-eco-number-input"
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            className="carbon-input font-mono-num"
            placeholder="예: ECO-1001"
            autoComplete="off"
          />
          <AutoNumberButton
            target="ECO"
            scopeId={scope.id}
            value={number}
            onNumber={setNumber}
            testId="pdm-eco-auto-number"
          />
          <p className="text-[11px] text-carbon-ink-muted mt-1">ECN 번호는 ECN-&lt;ECO 번호&gt;로 만들어지므로 ECO 번호는 60자 이하여야 합니다.</p>
        </div>
        <div>
          <label htmlFor="pdm-eco-title-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            제목
          </label>
          <input
            id="pdm-eco-title-input"
            data-testid="pdm-eco-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="carbon-input"
            placeholder="예: 플레이트 두께 변경"
            autoComplete="off"
          />
        </div>
        <div>
          <label htmlFor="pdm-eco-reason-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            변경 사유 (선택)
          </label>
          <textarea
            id="pdm-eco-reason-input"
            data-testid="pdm-eco-reason-input"
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="carbon-input"
          />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            type="submit"
            disabled={create.pending || reloading || baseVersion === null}
            data-testid="pdm-create-eco-submit"
          >
            {create.pending ? '만드는 중...' : 'ECO 만들기'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

interface EcoDraftItem extends EcoItemInput {
  /** 화면 표시용 식별 정보. 서버에 보낼 때는 toEcoItemInputs로 계약 필드만 추린다. */
  meta: {
    usage: BomUsage | null;
    number: string;
    name: string;
    from: EcoRevisionRef | null;
    to: EcoRevisionRef | null;
    fileAttached?: boolean | null;
  };
}

interface EcoDraftValue {
  title: string;
  reason: string;
  items: EcoDraftItem[];
}

function toDraftValue(eco: Eco): EcoDraftValue {
  return {
    title: eco.title,
    reason: eco.reason ?? '',
    items: eco.items.map((item) => ({
      entityType: item.entityType,
      entityId: item.entityId,
      fromRevisionId: item.from?.revisionId ?? null,
      toRevisionId: item.to.revisionId,
      meta: {
        usage: item.usage ?? null,
        number: item.number,
        name: item.name,
        from: item.from,
        to: item.to,
        fileAttached: item.fileAttached,
      },
    })),
  };
}

function toEcoItemInputs(items: EcoDraftItem[]): EcoItemInput[] {
  return items.map((item) => ({
    entityType: item.entityType,
    entityId: item.entityId,
    fromRevisionId: item.fromRevisionId ?? null,
    toRevisionId: item.toRevisionId,
  }));
}

function formatEcoRevisionRef(ref: EcoRevisionRef): string {
  return `${formatPdmRevisionLabel(ref.revisionLabel, ref.iteration)} · ${LIFECYCLE_LABELS[ref.state]}`;
}

const EcoDetailPanel: React.FC<{
  scoped: PdmScope;
  ecoId: string;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<Eco>>>;
}> = ({ scoped, ecoId, listQuery }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const targetId = `eco:${ecoId}`;
  const locale = useCurrentLocale();
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const [submitOpen, setSubmitOpen] = useState(false);

  useEffect(() => {
    setSubmitOpen(false);
    setCancelledNumber(null);
  }, [scoped.id, ecoId, sessionEpoch]);

  const detailQuery = useScopedQuery<{ scopeVersion: number; item: Eco }>({
    scopeId: scoped.id,
    targetId,
    load: (ctx) => pdmApi.getEco(scoped.id, ecoId, ctx),
  });
  useEcnReadAccess(detailQuery.error);
  const { unread: savedUnread, markSaved } = useSavedUnread(detailQuery);
  const reloadBoth = async () => {
    await detailQuery.reload();
    await listQuery.reload();
  };
  const reloadAfterWrite = async () => {
    markSaved();
    await reloadBoth();
  };
  /** 이 화면에서 취소한 ECO의 번호. 확인 창과 취소 버튼이 사라지므로 결과 안내로 초점을 옮긴다. */
  const [cancelledNumber, setCancelledNumber] = useState<string | null>(null);
  const cancelDoneRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (cancelledNumber !== null) cancelDoneRef.current?.focus();
  }, [cancelledNumber]);
  const cancelUnread = cancelledNumber !== null && savedUnread;
  const item = detailQuery.data?.item ?? null;
  const editable =
    !!item &&
    permissions.canEditDraft(item.ownerId) &&
    item.status === 'DRAFT';
  const lockedReason = !permissions.canEdit
    ? 'ROLE'
    : item && !permissions.isOwner(item.ownerId)
      ? 'NOT_OWNER'
      : item && item.status !== 'DRAFT'
        ? item.status
        : null;

  const editor = usePdmDraftSave<Eco, EcoDraftValue, EcoPut>({
    scopeId: scoped.id,
    targetId,
    detailQuery,
    editable,
    toValue: toDraftValue,
    validate: (value) => validateRequiredText(value.title, '제목', TITLE_MAX) ?? validateReason(value.reason),
    toPayload: (value) => ({
      title: value.title.trim(),
      reason: value.reason.trim() || null,
      items: toEcoItemInputs(value.items),
    }),
    send: (payload, version, ctx) => pdmApi.putEco(scoped.id, ecoId, payload, version, ctx),
    reloadAfterSave: reloadAfterWrite,
    onLateScopeChange: () => void reloadBoth(),
  });
  const { draft, conflict } = editor;

  const addItem = (input: EcoDraftItem): string | null => {
    if (!draft.value) return '초안을 불러오는 중입니다.';
    if (draft.value.items.some((it) => it.entityType === input.entityType && it.entityId === input.entityId)) {
      return '같은 유형·대상은 한 ECO에 한 번만 담을 수 있습니다.';
    }
    draft.edit((cur) => ({ ...cur, items: [...cur.items, input] }));
    return null;
  };

  const removeItem = (index: number) => {
    draft.edit((cur) => ({ ...cur, items: cur.items.filter((_, i) => i !== index) }));
  };

  const canSubmit =
    editable &&
    !!draft.value &&
    !draft.dirty &&
    !conflict &&
    draft.value.items.length > 0 &&
    !editor.pending;
  const submitDisabledReason = !editable
    ? '소유자만 DRAFT ECO를 상신할 수 있습니다.'
    : draft.dirty
      ? '먼저 초안을 저장하세요.'
      : conflict
        ? '충돌을 먼저 해결하세요.'
        : draft.value && draft.value.items.length === 0
          ? '변경 대상을 한 건 이상 추가하세요.'
          : undefined;

  return (
    <div className="space-y-4" data-testid="pdm-eco-detail">
      {cancelledNumber !== null && (
        <div
          ref={cancelDoneRef}
          role="status"
          tabIndex={-1}
          lang={locale}
          data-testid="pdm-eco-cancel-done"
          className="border border-carbon-success border-l-4 bg-carbon-canvas p-3 text-sm text-carbon-ink [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-carbon-focus"
        >
          {translate(locale, cancelUnread && detailQuery.error !== null ? 'ecoCancel.doneUnread' : 'ecoCancel.done', { number: cancelledNumber })}
        </div>
      )}
      <PdmReadError
        query={detailQuery}
        failed="ECO 상세를 불러오지 못했습니다."
        stale={cancelUnread ? null : undefined}
        saved={savedUnread && !cancelUnread}
        retryLabel={cancelUnread ? translate(locale, 'ecoCancel.retry') : undefined}
        retryLang={cancelUnread ? locale : undefined}
      />
      {detailQuery.status === 'loading' ? (
        <LoadingState label="ECO 상세를 불러오는 중입니다..." />
      ) : detailQuery.data && item ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{item.number}</span>
                <StatusBadge tone={ecoTone(item.status)} label={ECO_STATUS_LABELS[item.status]} />
              </div>
              <h2 className="text-lg font-semibold text-carbon-ink mt-1">{item.title}</h2>
              <p className="text-xs text-carbon-ink-muted mt-1">
                소유자 {userDisplayName(item.ownerId)} · 대상 {item.items.length}건
                {item.reason ? ` · 사유: ${item.reason}` : ''}
              </p>
              <div className="flex flex-wrap items-center gap-3 mt-2 text-xs">
                {item.ecrId && (
                  <Link
                    to={ecrUrl(scoped.id, item.ecrId)}
                    className="text-carbon-accent hover:underline inline-flex items-center gap-1"
                    data-testid="pdm-eco-ecr-link"
                  >
                    원본 ECR 보기
                    <ArrowRight className="w-3 h-3" aria-hidden="true" />
                  </Link>
                )}
                {item.lastApprovalId && (
                  <Link
                    to={`/approvals?box=sent&id=${encodeURIComponent(item.lastApprovalId)}`}
                    className="text-carbon-accent hover:underline inline-flex items-center gap-1"
                    data-testid="pdm-eco-approval-link"
                  >
                    결재 요청 {item.lastApprovalId.slice(0, 8)} · 공통 결재함에서 보기
                    <ArrowRight className="w-3 h-3" aria-hidden="true" />
                  </Link>
                )}
                {item.ecnId && (
                  <Link
                    to={ecnUrl(scoped.id, item.ecnId)}
                    className="text-carbon-accent hover:underline inline-flex items-center gap-1"
                    data-testid="pdm-eco-ecn-link"
                  >
                    생성된 ECN 보기
                    <ArrowRight className="w-3 h-3" aria-hidden="true" />
                  </Link>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="tertiary" size="sm" data-testid="pdm-eco-refresh-btn" onClick={() => void detailQuery.reload()}>
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                다시 조회
              </Button>
              {item.status === 'DRAFT' && (
                <PdmOwnerChange
                  scoped={scoped}
                  entityType="ECO"
                  entityId={ecoId}
                  ownerId={item.ownerId}
                  version={detailQuery.data.scopeVersion}
                  disabledReason={draft.dirty ? '저장하지 않은 초안을 먼저 저장하거나 버리세요.' : undefined}
                  onChanged={(saved) => (saved ? reloadAfterWrite() : reloadBoth())}
                  onLateScopeChange={() => void reloadBoth()}
                />
              )}
              {editable && !item.lastApprovalId && scoped.policies?.ecoCancellation && (
                <PdmRecoveryAction
                  scopeId={scoped.id}
                  targetId={ecoId}
                  identity={`${item.ownerId}|${item.title}|${item.ecrId ?? ''}|${item.items.length}`}
                  version={detailQuery.data.scopeVersion}
                  number={item.number}
                  keys={{ action: 'ecoCancel.action', title: 'ecoCancel.title', effect: 'ecoCancel.effect', pending: 'ecoCancel.pending' }}
                  details={[
                    { label: 'pdmRecovery.number', value: item.number },
                    { label: 'ecoCancel.ecoTitle', value: item.title },
                    { label: 'ecoCancel.ecr', value: translate(locale, item.ecrId ? 'ecoCancel.ecrLinked' : 'ecoCancel.ecrNone') },
                  ]}
                  disabledReason={
                    draft.dirty
                      ? translate(locale, 'ecoCancel.dirty')
                      : item.items.length > 0
                        ? translate(locale, 'ecoCancel.hasItems')
                        : undefined
                  }
                  testId="pdm-eco-cancel"
                  send={(input, version, ctx) => pdmApi.cancelEco(scoped.id, ecoId, input, version, ctx)}
                  onDone={() => {
                    setCancelledNumber(item.number);
                    return reloadAfterWrite();
                  }}
                  onRejected={reloadBoth}
                  onLateScopeChange={() => void reloadBoth()}
                />
              )}
              <Button
                variant="primary"
                size="sm"
                data-testid="pdm-eco-submit-btn"
                disabled={!canSubmit}
                disabledReason={submitDisabledReason}
                onClick={() => setSubmitOpen(true)}
              >
                <CheckSquare className="w-3.5 h-3.5" aria-hidden="true" />
                결재 상신
              </Button>
            </div>
          </div>

          {item.cancellation && (
            <p
              lang={locale}
              className="border border-carbon-hairline border-l-4 border-l-carbon-hairline-control bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink whitespace-pre-wrap [overflow-wrap:anywhere]"
              data-testid="pdm-eco-cancellation"
            >
              {translate(locale, 'ecoCancel.cancelled', {
                user: userDisplayName(item.cancellation.cancelledBy),
                time: formatUtcDateTime(item.cancellation.cancelledAt),
                reason: item.cancellation.reason,
              })}
            </p>
          )}

          {lockedReason && (
            <p
              className="border border-carbon-hairline border-l-4 border-l-carbon-hairline-control bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink"
              data-testid="pdm-eco-readonly-reason"
            >
              편집 읽기 전용 —{' '}
              {lockedReason === 'ROLE'
                ? PDM_READONLY_REASON_LABELS.ROLE
                : lockedReason === 'NOT_OWNER'
                  ? PDM_READONLY_REASON_LABELS.NOT_OWNER
                  : lockedReason === 'IN_REVIEW'
                    ? '결재 중인 ECO는 편집할 수 없습니다.'
                    : lockedReason === 'CANCELLED'
                      ? translate(locale, 'ecoCancel.readOnly')
                      : '발행이 완료된 ECO는 변경할 수 없습니다.'}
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
              data-testid="pdm-eco-edit-form"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-carbon-ink">ECO 초안 편집</h3>
                <div className="flex items-center gap-2 text-xs text-carbon-ink-muted" role="status" aria-live="polite">
                  {draft.dirty && <span data-testid="pdm-eco-dirty-indicator">수정됨</span>}
                  {editor.pending && <span>저장 중...</span>}
                  <span className="font-mono-num">기준 v{draft.baseVersion}</span>
                </div>
              </div>
              <PdmDraftAlerts editor={editor} detailQuery={detailQuery} />
              <div>
                <label htmlFor="pdm-eco-edit-title" className="block text-xs font-semibold text-carbon-ink mb-1">
                  제목
                </label>
                <input
                  id="pdm-eco-edit-title"
                  data-testid="pdm-eco-edit-title"
                  value={draft.value.title}
                  onChange={(e) => {
                    const value = e.target.value;
                    draft.edit((cur) => ({ ...cur, title: value }));
                  }}
                  className="carbon-input"
                />
              </div>
              <div>
                <label htmlFor="pdm-eco-edit-reason" className="block text-xs font-semibold text-carbon-ink mb-1">
                  변경 사유
                </label>
                <textarea
                  id="pdm-eco-edit-reason"
                  data-testid="pdm-eco-edit-reason"
                  rows={2}
                  value={draft.value.reason}
                  onChange={(e) => {
                    const value = e.target.value;
                    draft.edit((cur) => ({ ...cur, reason: value }));
                  }}
                  className="carbon-input"
                />
              </div>

              <section className="space-y-2" aria-label="ECO 변경 대상">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-semibold text-carbon-ink">변경 대상 (고정 개정)</h4>
                  <span className="text-[11px] text-carbon-ink-muted">대상 {draft.value.items.length}건</span>
                </div>
                {draft.value.items.length === 0 ? (
                  <p className="text-xs text-carbon-ink-muted border border-carbon-hairline p-3 bg-carbon-surface-1">
                    아직 변경 대상이 없습니다. 아래에서 품목·BOM·문서를 추가하세요.
                  </p>
                ) : (
                  <ul className="divide-y divide-carbon-hairline border border-carbon-hairline" data-testid="pdm-eco-item-list">
                    {draft.value.items.map((entry, index) => (
                        <li key={`${entry.entityType}:${entry.entityId}`} className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="space-y-0.5 min-w-0">
                            <p className="font-medium text-carbon-ink">
                              <span className="font-mono-num mr-1.5">{entry.meta.usage ?? entry.entityType}</span>
                              <span className="font-mono-num">{entry.meta.number}</span>{' '}
                              <span>{entry.meta.name}</span>
                            </p>
                            <p className="text-carbon-ink-muted text-[11px] break-all">
                              {entry.meta.from ? `이전 ${formatEcoRevisionRef(entry.meta.from)}` : '신규 대상'} →{' '}
                              {entry.meta.to
                                ? `고정 ${formatEcoRevisionRef(entry.meta.to)} · ${entry.toRevisionId}`
                                : `고정 개정 ${entry.toRevisionId}`}
                            </p>
                            <MissingFileNotice fileAttached={entry.meta.fileAttached} required={scoped.policies?.documentFileRequired ?? false} />
                            {entry.meta.usage === 'MBOM' && (
                              <EcoTargetMbomWarnings
                                scopeId={scoped.id}
                                version={detailQuery.data!.scopeVersion}
                                target={{
                                  bomId: entry.entityId,
                                  revisionId: entry.toRevisionId,
                                  number: entry.meta.number,
                                  name: entry.meta.name,
                                  revision: entry.meta.to && formatPdmRevisionLabel(entry.meta.to.revisionLabel, entry.meta.to.iteration),
                                }}
                              />
                            )}
                          </div>
                          <Button
                            variant="danger"
                            size="sm"
                            data-testid={`pdm-eco-item-remove-${index}`}
                            onClick={() => removeItem(index)}
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            제거
                          </Button>
                        </li>
                    ))}
                  </ul>
                )}
                <EcoItemPicker scoped={scoped} onAdd={addItem} />
              </section>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  type="submit"
                  data-testid="pdm-eco-save-btn"
                  disabled={!draft.dirty || editor.pending || !!conflict}
                  disabledReason={conflict ? '충돌을 먼저 해결하세요.' : !draft.dirty ? '변경된 내용이 없습니다.' : undefined}
                >
                  {editor.pending ? '저장 중...' : '초안 저장'}
                </Button>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-eco-discard-btn"
                  disabled={!draft.dirty || editor.pending}
                  onClick={() => editor.setDiscardOpen(true)}
                >
                  변경 버리기
                </Button>
              </div>
            </form>
          )}

          {!editable && (
            <section className="space-y-2" aria-label="ECO 변경 대상">
              <h3 className="text-sm font-semibold text-carbon-ink">ECO 내용</h3>
              {item.reason && <p className="text-xs text-carbon-ink-muted whitespace-pre-wrap">{item.reason}</p>}
              {item.items.length === 0 ? (
                <EmptyState title="변경 대상이 없습니다." />
              ) : (
                <TableScroll label="ECO 대상 표" className="border border-carbon-hairline" data-testid="pdm-eco-items-table">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                        <th className="py-2 px-3 font-semibold">유형</th>
                        <th className="py-2 px-3 font-semibold">번호</th>
                        <th className="py-2 px-3 font-semibold">이름</th>
                        <th className="py-2 px-3 font-semibold">변경 전</th>
                        <th className="py-2 px-3 font-semibold">변경 후</th>
                      </tr>
                    </thead>
                    <tbody>
                      {item.items.map((entry) => (
                        <React.Fragment key={`${entry.entityType}:${entry.entityId}`}>
                          <tr className={entry.usage === 'MBOM' ? undefined : 'border-b border-carbon-hairline'}>
                            <td className="py-2 px-3 font-mono-num">{entry.usage ?? entry.entityType}</td>
                            <td className="cell-number py-2 px-3 font-mono-num">{entry.number}</td>
                            <td className="cell-name py-2 px-3">{entry.name}</td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {entry.from
                                ? formatEcoRevisionRef(entry.from)
                                : '—'}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {formatEcoRevisionRef(entry.to)} <MissingFileNotice fileAttached={entry.fileAttached} />
                            </td>
                          </tr>
                          {entry.usage === 'MBOM' && (
                            <tr className="border-b border-carbon-hairline">
                              <td colSpan={5} className="pb-2 px-3">
                                <div className="table-note">
                                  <EcoTargetMbomWarnings scopeId={scoped.id} version={detailQuery.data!.scopeVersion} target={mbomTargetOf(entry)} />
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </TableScroll>
              )}
            </section>
          )}

          <EcoImpactPanel scopeId={scoped.id} eco={item} version={detailQuery.data.scopeVersion} dirty={draft.dirty} />
        </>
      ) : null}

      <PdmDiscardDraftModal editor={editor} testIdPrefix="pdm-eco">
        저장하지 않은 ECO 초안 변경을 버리고 최신 서버 내용으로 되돌립니다.
      </PdmDiscardDraftModal>

      <ChangeSubmitModal
        entity="ECO"
        entityId={ecoId}
        scopeId={scoped.id}
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        description="상신하면 모든 대상이 IN_REVIEW로 동결되며, 반려·회수되면 DRAFT와 IN_WORK로 돌아갑니다."
        baseVersion={detailQuery.data?.scopeVersion ?? null}
        missingVersionMessage="ECO를 다시 조회한 뒤 시도하세요."
        reloading={detailQuery.status === 'refreshing'}
        detailError={detailQuery.error}
        onReloadDetail={detailQuery.reload}
        showMemberDetail
        listTestId="pdm-eco-approver-list"
        send={(payload, version, ctx) => pdmApi.submitEco(scoped.id, ecoId, payload, version, ctx)}
        onRejected={async (error) => {
          if (isStaleVersion(error)) await reloadBoth();
        }}
        onLateScopeChange={() => void reloadBoth()}
        onSubmitted={async () => {
          setSubmitOpen(false);
          await reloadAfterWrite();
        }}
      />
    </div>
  );
};

const EcoItemPicker: React.FC<{
  scoped: PdmScope;
  onAdd: (input: EcoDraftItem) => string | null;
}> = ({ scoped, onAdd }) => {
  const [entityType, setEntityType] = useState<ChangeEntityType>('PART');
  const [entityId, setEntityId] = useState('');
  const [toRevisionId, setToRevisionId] = useState('');
  const [pickerError, setPickerError] = useState<string | null>(null);
  const locale = useCurrentLocale();

  const { targets, listQuery, listLoading, revisionsQuery } = useChangeTargets(scoped.id, entityType, entityId);

  useEffect(() => {
    const list = revisionsQuery.data ?? [];
    if (!entityId || list.length === 0) return;
    if (!toRevisionId || !list.some((r) => r.revisionId === toRevisionId)) {
      setToRevisionId(list[0].revisionId);
    }
  }, [revisionsQuery.data, entityId, toRevisionId]);

  // 서버는 가장 최근에 발행된 개정만 변경 전 개정으로 받고, 발행된 적이 있으면 비워 둘 수 없다.
  const releasedRevision =
    (entityId ? (revisionsQuery.data ?? []) : [])
      .filter((r) => r.state === 'RELEASED')
      .sort((a, b) => b.sequenceNo - a.sequenceNo)[0] ?? null;

  /** 읽지 못했을 뿐 발행된 개정이 없다는 뜻이 아니다. */
  const revisionsUnread = revisionsQuery.status === 'error' && revisionsQuery.data === null;

  const options = targets.map(({ id, usage, number, name, revision }) => {
    const label = formatPdmRevisionLabel(revision.revisionLabel, revision.iteration);
    return { id, label: usage ? `${usage} · ${number} ${name} · ${label}` : `${number} — ${name} (${label})` };
  });

  const chosenRevision = entityId ? (revisionsQuery.data ?? []).find((rev) => rev.revisionId === toRevisionId) : undefined;

  const add = () => {
    setPickerError(null);
    if (!entityId || !toRevisionId) {
      setPickerError('대상과 변경 후 개정을 선택하세요.');
      return;
    }
    const revisions = revisionsQuery.data ?? [];
    const toRev = revisions.find((rev) => rev.revisionId === toRevisionId);
    const fromRev = releasedRevision;
    const target = targets.find((t) => t.id === entityId);
    if (!toRev) {
      setPickerError('고정할 개정 정보를 불러온 뒤 다시 선택하세요.');
      return;
    }
    const error = onAdd({
      entityType,
      entityId,
      fromRevisionId: fromRev?.revisionId ?? null,
      toRevisionId: toRev.revisionId,
      meta: {
        usage: target?.usage ?? null,
        number: target?.number ?? entityId,
        name: target?.name ?? entityType,
        from: fromRev
          ? {
              revisionId: fromRev.revisionId,
              revisionLabel: fromRev.revisionLabel,
              iteration: fromRev.iteration,
              state: fromRev.state,
            }
          : null,
        to: {
          revisionId: toRev.revisionId,
          revisionLabel: toRev.revisionLabel,
          iteration: toRev.iteration,
          state: toRev.state,
        },
        fileAttached: toRev.fileAttached,
      },
    });
    if (error) setPickerError(error);
  };

  return (
    <div className="border border-carbon-hairline bg-carbon-surface-1 p-3 space-y-2" data-testid="pdm-eco-item-picker">
      <p className="text-xs font-semibold text-carbon-ink">변경 대상 추가</p>
      <PdmReadError query={listQuery} failed="대상 목록을 불러오지 못했습니다." />
      {pickerError && (
        <p role="alert" data-testid="pdm-eco-picker-error" className="text-xs text-carbon-error">
          {pickerError}
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div>
          <label htmlFor="pdm-eco-item-type" className="block text-[11px] text-carbon-ink-muted mb-1">
            유형
          </label>
          <select
            id="pdm-eco-item-type"
            data-testid="pdm-eco-item-type"
            value={entityType}
            onChange={(e) => {
              setEntityType(e.target.value as ChangeEntityType);
              setEntityId('');
              setToRevisionId('');
              setPickerError(null);
            }}
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            <option value="PART">PART · 품목</option>
            <option value="BOM">BOM · BOM 개정</option>
            <option value="DOCUMENT">DOCUMENT · 문서</option>
          </select>
        </div>
        <div>
          <label htmlFor="pdm-eco-item-entity" className="block text-[11px] text-carbon-ink-muted mb-1">
            대상
          </label>
          <select
            id="pdm-eco-item-entity"
            data-testid="pdm-eco-item-entity"
            value={entityId}
            disabled={listLoading}
            onChange={(e) => {
              setEntityId(e.target.value);
              setToRevisionId('');
            }}
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            <option value="">
              {listLoading ? '불러오는 중...' : listQuery.data === null ? '불러오지 못함' : options.length === 0 ? '대상 없음' : '대상 선택'}
            </option>
            {options.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="pdm-eco-item-from" className="block text-[11px] text-carbon-ink-muted mb-1">
            변경 전 개정
          </label>
          <select
            id="pdm-eco-item-from"
            data-testid="pdm-eco-item-from"
            disabled={!entityId || revisionsQuery.status === 'loading'}
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            {releasedRevision ? (
              <option value={releasedRevision.revisionId}>
                {formatPdmRevisionLabel(releasedRevision.revisionLabel, releasedRevision.iteration)} ·{' '}
                {LIFECYCLE_LABELS[releasedRevision.state]}
              </option>
            ) : (
              <option value="">{revisionsUnread ? '불러오지 못함' : '없음 (신규)'}</option>
            )}
          </select>
        </div>
        <div>
          <label htmlFor="pdm-eco-item-to" className="block text-[11px] text-carbon-ink-muted mb-1">
            변경 후 개정
          </label>
          <select
            id="pdm-eco-item-to"
            data-testid="pdm-eco-item-to"
            value={toRevisionId}
            disabled={!entityId || revisionsQuery.status === 'loading'}
            onChange={(e) => setToRevisionId(e.target.value)}
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            <option value="">
              {revisionsQuery.status === 'loading' ? '불러오는 중...' : revisionsUnread ? '불러오지 못함' : '개정 선택'}
            </option>
            {(revisionsQuery.data ?? []).map((rev) => (
              <option key={rev.revisionId} value={rev.revisionId}>
                {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
                {rev.fileAttached === false ? ` · ${translate(locale, 'pdmFile.missing')}` : ''}
              </option>
            ))}
          </select>
        </div>
      </div>
      <MissingFileNotice
        fileAttached={chosenRevision?.fileAttached}
        required={scoped.policies?.documentFileRequired ?? false}
        testId="pdm-eco-picker-missing-file"
      />
      <PdmReadError query={revisionsQuery} failed="개정을 불러오지 못했습니다." />
      <div className="flex justify-end">
        <Button
          variant="tertiary"
          size="sm"
          data-testid="pdm-eco-item-add-btn"
          disabled={!entityId || !toRevisionId || listQuery.data === null}
          onClick={add}
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          대상 추가
        </Button>
      </div>
    </div>
  );
};

export default PdmEcoPage;
