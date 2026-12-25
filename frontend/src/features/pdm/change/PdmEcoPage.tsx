import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckSquare, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { ECO_STATUS_LABELS, LIFECYCLE_LABELS, PDM_READONLY_REASON_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomSummary,
  BomUsage,
  Eco,
  EcoCreate,
  EcoItemInput,
  EcoPut,
  EcoRevisionRef,
  EcoSubmit,
  Part,
  PdmDocument,
  PdmItemsResponse,
  PdmMember,
  PdmRevisionView,
  PdmScope,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices, useScopedMutation, useScopedQuery, useVersionedDraft } from '../../../hooks';
import { PdmDraftConflictNotice } from '../common/PdmDraftConflictNotice';
import { draftConflict } from '../common/pdmDraftState';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmScopeHeader } from '../common/PdmScopeHeader';
import { formatPdmRevisionLabel, isStaleVersion, toDisplayError, validateRequiredText } from '../common/pdmHelpers';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { PdmOwnerChange } from '../common/PdmOwnerChange';
import { EcoImpactPanel } from './EcoImpactPanel';
import { EcoTargetMbomWarnings, mbomTargetOf } from './MbomWarnings';

function ecoTone(status: Eco['status']): BadgeTone {
  switch (status) {
    case 'DRAFT':
      return 'neutral';
    case 'IN_REVIEW':
      return 'warning';
    case 'RELEASED':
      return 'success';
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

  return (
    <div className="space-y-6" data-testid="pdm-eco-page">
      <PdmScopeHeader
        scopeState={scopeState}
        title="설계 변경 (ECO)"
        description="ECO 초안에 변경 대상을 고정하고 공통 결재함으로 상신합니다. 최종 승인 때 대상 전체가 발행되고 ECN이 한 건 생성됩니다."
      />
      {scopeState.scope ? (
        <EcoWorkspace key={scopeState.scope.id} scope={scopeState.scope} />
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
  const ecoParam = searchParams.get('eco');
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => setCreateOpen(false), [sessionEpoch]);

  const listQuery = useScopedQuery<PdmItemsResponse<Eco>>({
    scopeId: scope.id,
    targetId: 'ecos',
    load: (ctx) => pdmApi.listEcos(scope.id, ctx),
  });
  const ecos = listQuery.data?.items ?? [];

  const selectEco = (ecoId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('eco', ecoId);
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-[#e0e0e0] bg-white min-w-0" aria-label="ECO 목록">
        <div className="p-3 border-b border-[#e0e0e0] bg-[#f4f4f4] flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#161616]">ECO 목록</h2>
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
          <p className="p-3 text-[11px] text-[#525252] border-b border-[#e0e0e0]" data-testid="pdm-eco-readonly-note">
            현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. ECO 작성·상신은 EDITOR·MANAGER가 소유자일 때만 할 수 있습니다.
          </p>
        )}
        <ErrorBanner error={toDisplayError(listQuery.error)} onReload={() => void listQuery.reload()} />
        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="ECO 목록을 불러오는 중입니다..." />
          </div>
        ) : ecos.length === 0 ? (
          <div className="p-3">
            <EmptyState title="등록된 ECO가 없습니다." description="새 ECO로 초안을 만들고 변경 대상을 추가하세요." />
          </div>
        ) : (
          <ul className="divide-y divide-[#e0e0e0]" data-testid="pdm-eco-list">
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
                      selected ? 'bg-[#edf5ff] border-l-4 border-l-[#0f62fe]' : 'bg-white hover:bg-[#f4f4f4]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-[#161616] break-all">{eco.number}</span>
                      <StatusBadge tone={ecoTone(eco.status)} label={ECO_STATUS_LABELS[eco.status]} />
                    </div>
                    <p className="text-xs text-[#161616]">{eco.title}</p>
                    <p className="text-[11px] text-[#525252]">
                      대상 {eco.items.length}건 · 소유자 {userDisplayName(eco.ownerId)}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="xl:col-span-8 border border-[#e0e0e0] bg-white p-4 min-w-0" aria-label="ECO 상세">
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
        onStale={() => void listQuery.reload()}
        onCreated={(eco) => {
          setCreateOpen(false);
          selectEco(eco.id);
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
  onStale: () => void;
  onCreated: (eco: Eco) => void;
}> = ({ open, onClose, scope, baseVersion, onStale, onCreated }) => {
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
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-create-eco-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-eco-number-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
          <p className="text-[11px] text-[#525252] mt-1">ECN 번호는 ECN-&lt;ECO 번호&gt;로 만들어지므로 ECO 번호는 60자 이하여야 합니다.</p>
        </div>
        <div>
          <label htmlFor="pdm-eco-title-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
          <label htmlFor="pdm-eco-reason-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
          <Button variant="primary" size="md" type="submit" disabled={create.pending} data-testid="pdm-create-eco-submit">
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
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);

  useEffect(() => {
    setValidationError(null);
    setDiscardOpen(false);
    setSubmitOpen(false);
  }, [scoped.id, ecoId, sessionEpoch]);

  const detailQuery = useScopedQuery<{ scopeVersion: number; item: Eco }>({
    scopeId: scoped.id,
    targetId,
    load: (ctx) => pdmApi.getEco(scoped.id, ecoId, ctx),
  });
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

  const snapshot = editable && detailQuery.data ? { value: toDraftValue(detailQuery.data.item), version: detailQuery.data.scopeVersion } : null;
  const draft = useVersionedDraft<EcoDraftValue>({ scopeId: scoped.id, targetId, snapshot });
  const save = useScopedMutation<EcoPut, PdmWriteResponse<Eco>>({
    scopeId: scoped.id,
    targetId,
    send: (payload, version, ctx) => pdmApi.putEco(scoped.id, ecoId, payload, version, ctx),
    onLateScopeChange: () => {
      void detailQuery.reload();
      void listQuery.reload();
    },
  });

  const stale = isStaleVersion(save.error);
  const conflict = draftConflict(stale, draft.remote);
  const validationSummary = validationError ?? (save.error && !stale ? toDisplayError(save.error) : null);

  const submitSave = async () => {
    setValidationError(null);
    if (!draft.value) return;
    const error = validateRequiredText(draft.value.title, '제목', TITLE_MAX) ?? validateReason(draft.value.reason);
    if (error) {
      setValidationError(error);
      return;
    }
    const submitted = draft.submission();
    if (!submitted) return;
    const outcome = await save.run(
      {
        title: submitted.value.title.trim(),
        reason: submitted.value.reason.trim() || null,
        items: toEcoItemInputs(submitted.value.items),
      },
      submitted.baseVersion,
    );
    if (outcome.kind === 'applied') {
      draft.markSaved(submitted, {
        value: toDraftValue(outcome.result.result),
        version: outcome.result.scopeVersion,
      });
      await detailQuery.reload();
      await listQuery.reload();
    } else if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
      await detailQuery.reload();
    }
  };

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
    !save.pending;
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
      {detailQuery.status === 'loading' ? (
        <LoadingState label="ECO 상세를 불러오는 중입니다..." />
      ) : detailQuery.data && item ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e0e0e0] pb-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-[#161616] break-all">{item.number}</span>
                <StatusBadge tone={ecoTone(item.status)} label={ECO_STATUS_LABELS[item.status]} />
              </div>
              <h2 className="text-lg font-semibold text-[#161616] mt-1">{item.title}</h2>
              <p className="text-xs text-[#525252] mt-1">
                소유자 {userDisplayName(item.ownerId)} · 대상 {item.items.length}건
                {item.reason ? ` · 사유: ${item.reason}` : ''}
              </p>
              <div className="flex flex-wrap items-center gap-3 mt-2 text-xs">
                {item.ecrId && (
                  <Link
                    to={`/pdm/ecr?scope=${encodeURIComponent(scoped.id)}&ecr=${encodeURIComponent(item.ecrId)}`}
                    className="text-[#0f62fe] hover:underline inline-flex items-center gap-1"
                    data-testid="pdm-eco-ecr-link"
                  >
                    원본 ECR 보기
                    <ArrowRight className="w-3 h-3" aria-hidden="true" />
                  </Link>
                )}
                {item.lastApprovalId && (
                  <Link
                    to={`/approvals?box=sent&id=${encodeURIComponent(item.lastApprovalId)}`}
                    className="text-[#0f62fe] hover:underline inline-flex items-center gap-1"
                    data-testid="pdm-eco-approval-link"
                  >
                    결재 요청 {item.lastApprovalId.slice(0, 8)} · 공통 결재함에서 보기
                    <ArrowRight className="w-3 h-3" aria-hidden="true" />
                  </Link>
                )}
                {item.ecnId && (
                  <Link
                    to={`/pdm/ecn?scope=${encodeURIComponent(scoped.id)}&ecn=${encodeURIComponent(item.ecnId)}`}
                    className="text-[#0f62fe] hover:underline inline-flex items-center gap-1"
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
                  onChanged={async () => {
                    await detailQuery.reload();
                    await listQuery.reload();
                  }}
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

          {lockedReason && (
            <p
              className="border border-[#e0e0e0] border-l-4 border-l-[#8d8d8d] bg-[#f4f4f4] px-3 py-2 text-xs text-[#161616]"
              data-testid="pdm-eco-readonly-reason"
            >
              편집 읽기 전용 —{' '}
              {lockedReason === 'ROLE'
                ? PDM_READONLY_REASON_LABELS.ROLE
                : lockedReason === 'NOT_OWNER'
                  ? PDM_READONLY_REASON_LABELS.NOT_OWNER
                  : lockedReason === 'IN_REVIEW'
                    ? '결재 중인 ECO는 편집할 수 없습니다.'
                    : '발행이 완료된 ECO는 변경할 수 없습니다.'}
              {lockedReason === 'ROLE' && ` (현재 역할: ${permissions.role ?? '비멤버'})`}
            </p>
          )}

          {editable && draft.value && draft.baseVersion !== null && (
            <form
              className="border border-[#e0e0e0] p-3 space-y-3 bg-[#fcfcfc]"
              onSubmit={(e) => {
                e.preventDefault();
                void submitSave();
              }}
              data-testid="pdm-eco-edit-form"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[#161616]">ECO 초안 편집</h3>
                <div className="flex items-center gap-2 text-xs text-[#525252]" role="status" aria-live="polite">
                  {draft.dirty && <span data-testid="pdm-eco-dirty-indicator">수정됨</span>}
                  {save.pending && <span>저장 중...</span>}
                  <span className="font-mono-num">기준 v{draft.baseVersion}</span>
                </div>
              </div>
              {conflict && (
                <PdmDraftConflictNotice
                  kind={conflict.kind}
                  remoteVersion={conflict.remoteVersion}
                  reloading={detailQuery.status === 'refreshing'}
                  onReload={() => void detailQuery.reload()}
                  onRebase={() => {
                    draft.rebase();
                    save.clearError();
                    setValidationError(null);
                  }}
                  onDiscard={() => setDiscardOpen(true)}
                />
              )}
              {validationSummary && !conflict && (
                <ErrorBanner
                  error={validationSummary}
                  onDismiss={() => {
                    setValidationError(null);
                    save.clearError();
                  }}
                />
              )}
              <div>
                <label htmlFor="pdm-eco-edit-title" className="block text-xs font-semibold text-[#161616] mb-1">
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
                <label htmlFor="pdm-eco-edit-reason" className="block text-xs font-semibold text-[#161616] mb-1">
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
                  <h4 className="text-xs font-semibold text-[#161616]">변경 대상 (고정 개정)</h4>
                  <span className="text-[11px] text-[#525252]">대상 {draft.value.items.length}건</span>
                </div>
                {draft.value.items.length === 0 ? (
                  <p className="text-xs text-[#525252] border border-[#e0e0e0] p-3 bg-[#f4f4f4]">
                    아직 변경 대상이 없습니다. 아래에서 품목·BOM·문서를 추가하세요.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#e0e0e0] border border-[#e0e0e0]" data-testid="pdm-eco-item-list">
                    {draft.value.items.map((entry, index) => (
                        <li key={`${entry.entityType}:${entry.entityId}`} className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="space-y-0.5 min-w-0">
                            <p className="font-medium text-[#161616]">
                              <span className="font-mono-num mr-1.5">{entry.meta.usage ?? entry.entityType}</span>
                              <span className="font-mono-num">{entry.meta.number}</span>{' '}
                              <span>{entry.meta.name}</span>
                            </p>
                            <p className="text-[#525252] text-[11px] break-all">
                              {entry.meta.from ? `이전 ${formatEcoRevisionRef(entry.meta.from)}` : '신규 대상'} →{' '}
                              {entry.meta.to
                                ? `고정 ${formatEcoRevisionRef(entry.meta.to)} · ${entry.toRevisionId}`
                                : `고정 개정 ${entry.toRevisionId}`}
                            </p>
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
                  disabled={!draft.dirty || save.pending || !!conflict}
                  disabledReason={conflict ? '충돌을 먼저 해결하세요.' : !draft.dirty ? '변경된 내용이 없습니다.' : undefined}
                >
                  {save.pending ? '저장 중...' : '초안 저장'}
                </Button>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-eco-discard-btn"
                  disabled={!draft.dirty || save.pending}
                  onClick={() => setDiscardOpen(true)}
                >
                  변경 버리기
                </Button>
              </div>
            </form>
          )}

          {!editable && (
            <section className="space-y-2" aria-label="ECO 변경 대상">
              <h3 className="text-sm font-semibold text-[#161616]">ECO 내용</h3>
              {item.reason && <p className="text-xs text-[#525252] whitespace-pre-wrap">{item.reason}</p>}
              {item.items.length === 0 ? (
                <EmptyState title="변경 대상이 없습니다." />
              ) : (
                <TableScroll label="ECO 대상 표" className="border border-[#e0e0e0]" data-testid="pdm-eco-items-table">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-[#f4f4f4] border-b border-[#e0e0e0] text-[#525252]">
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
                          <tr className={entry.usage === 'MBOM' ? undefined : 'border-b border-[#e0e0e0]'}>
                            <td className="py-2 px-3 font-mono-num">{entry.usage ?? entry.entityType}</td>
                            <td className="cell-number py-2 px-3 font-mono-num">{entry.number}</td>
                            <td className="cell-name py-2 px-3">{entry.name}</td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {entry.from
                                ? formatEcoRevisionRef(entry.from)
                                : '—'}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {formatEcoRevisionRef(entry.to)}
                            </td>
                          </tr>
                          {entry.usage === 'MBOM' && (
                            <tr className="border-b border-[#e0e0e0]">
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
      ) : (
        <div className="space-y-3">
          <ErrorBanner error={toDisplayError(detailQuery.error)} onReload={() => void detailQuery.reload()} />
        </div>
      )}

      <Modal open={discardOpen} title="변경 내용을 버릴까요?" onClose={() => setDiscardOpen(false)} testId="pdm-eco-discard-modal">
        <p className="text-sm text-[#161616]">저장하지 않은 ECO 초안 변경을 버리고 최신 서버 내용으로 되돌립니다.</p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={() => setDiscardOpen(false)}>
            취소
          </Button>
          <Button
            variant="danger"
            size="md"
            data-testid="pdm-eco-discard-confirm"
            onClick={() => {
              draft.discard();
              save.clearError();
              setValidationError(null);
              setDiscardOpen(false);
            }}
          >
            버리기
          </Button>
        </div>
      </Modal>

      <EcoSubmitModal
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        scoped={scoped}
        ecoId={ecoId}
        baseVersion={detailQuery.data?.scopeVersion ?? null}
        reloading={detailQuery.status === 'refreshing'}
        onStale={async () => {
          await detailQuery.reload();
          await listQuery.reload();
        }}
        onSubmitted={async () => {
          setSubmitOpen(false);
          await detailQuery.reload();
          await listQuery.reload();
        }}
      />
    </div>
  );
};

const EcoItemPicker: React.FC<{
  scoped: PdmScope;
  onAdd: (input: EcoDraftItem) => string | null;
}> = ({ scoped, onAdd }) => {
  const [entityType, setEntityType] = useState<'PART' | 'BOM' | 'DOCUMENT'>('PART');
  const [entityId, setEntityId] = useState('');
  const [toRevisionId, setToRevisionId] = useState('');
  const [pickerError, setPickerError] = useState<string | null>(null);

  const partsQuery = useScopedQuery<PdmItemsResponse<Part>>({
    scopeId: scoped.id,
    targetId: 'eco-picker-parts',
    enabled: entityType === 'PART',
    load: (ctx) => pdmApi.listParts(scoped.id, '', ctx),
  });
  const bomsQuery = useScopedQuery<PdmItemsResponse<BomSummary>>({
    scopeId: scoped.id,
    targetId: 'eco-picker-boms',
    enabled: entityType === 'BOM',
    load: (ctx) => pdmApi.listBoms(scoped.id, null, ctx, 'ALL'),
  });
  const docsQuery = useScopedQuery<PdmItemsResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: 'eco-picker-docs',
    enabled: entityType === 'DOCUMENT',
    load: (ctx) => pdmApi.listDocuments(scoped.id, '', ctx),
  });

  useEffect(() => {
    setEntityId('');
    setToRevisionId('');
    setPickerError(null);
  }, [entityType]);

  const revisionsQuery = useScopedQuery<PdmRevisionView[]>({
    scopeId: scoped.id,
    targetId: `eco-picker-rev:${entityType}:${entityId || 'none'}`,
    enabled: !!entityId,
    load: async (ctx): Promise<PdmRevisionView[]> => {
      if (entityType === 'PART') return (await pdmApi.listPartRevisions(scoped.id, entityId, ctx)).items;
      if (entityType === 'BOM') return (await pdmApi.listBomRevisions(scoped.id, entityId, ctx)).items;
      const versions = await pdmApi.listDocumentVersions(scoped.id, entityId, ctx);
      return versions.items.map((v) => v.revision);
    },
  });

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

  const options: Array<{ id: string; label: string }> =
    entityType === 'PART'
      ? (partsQuery.data?.items ?? []).map((p) => ({
          id: p.id,
          label: `${p.number} — ${p.name} (${formatPdmRevisionLabel(p.revision.revisionLabel, p.revision.iteration)})`,
        }))
      : entityType === 'BOM'
        ? (bomsQuery.data?.items ?? []).map((b) => ({
            id: b.id,
            label: `${b.usage} · ${b.rootPartNumber} ${b.rootPartName} · ${formatPdmRevisionLabel(b.revision.revisionLabel, b.revision.iteration)}`,
          }))
        : (docsQuery.data?.items ?? []).map((d) => ({
            id: d.id,
            label: `${d.number} — ${d.title} (${formatPdmRevisionLabel(d.revision.revisionLabel, d.revision.iteration)})`,
          }));

  const listLoading =
    (entityType === 'PART' && partsQuery.status === 'loading') ||
    (entityType === 'BOM' && bomsQuery.status === 'loading') ||
    (entityType === 'DOCUMENT' && docsQuery.status === 'loading');
  const listError =
    entityType === 'PART'
      ? partsQuery.error
      : entityType === 'BOM'
        ? bomsQuery.error
        : docsQuery.error;

  const add = () => {
    setPickerError(null);
    if (!entityId || !toRevisionId) {
      setPickerError('대상과 변경 후 개정을 선택하세요.');
      return;
    }
    const revisions = revisionsQuery.data ?? [];
    const toRev = revisions.find((rev) => rev.revisionId === toRevisionId);
    const fromRev = releasedRevision;
    const selectedPart = entityType === 'PART' ? partsQuery.data?.items.find((p) => p.id === entityId) : undefined;
    const selectedBom = entityType === 'BOM' ? bomsQuery.data?.items.find((b) => b.id === entityId) : undefined;
    const selectedDoc = entityType === 'DOCUMENT' ? docsQuery.data?.items.find((d) => d.id === entityId) : undefined;
    const number = selectedPart?.number ?? selectedBom?.rootPartNumber ?? selectedDoc?.number ?? entityId;
    const name = selectedPart?.name ?? selectedBom?.rootPartName ?? selectedDoc?.title ?? entityType;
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
        usage: selectedBom?.usage ?? null,
        number,
        name,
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
      },
    });
    if (error) setPickerError(error);
  };

  return (
    <div className="border border-[#e0e0e0] bg-[#f4f4f4] p-3 space-y-2" data-testid="pdm-eco-item-picker">
      <p className="text-xs font-semibold text-[#161616]">변경 대상 추가</p>
      <ErrorBanner error={toDisplayError(listError)} />
      {pickerError && (
        <p role="alert" data-testid="pdm-eco-picker-error" className="text-xs text-[#da1e28]">
          {pickerError}
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div>
          <label htmlFor="pdm-eco-item-type" className="block text-[11px] text-[#525252] mb-1">
            유형
          </label>
          <select
            id="pdm-eco-item-type"
            data-testid="pdm-eco-item-type"
            value={entityType}
            onChange={(e) => setEntityType(e.target.value as 'PART' | 'BOM' | 'DOCUMENT')}
            className="h-8 w-full bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            <option value="PART">PART · 품목</option>
            <option value="BOM">BOM · BOM 개정</option>
            <option value="DOCUMENT">DOCUMENT · 문서</option>
          </select>
        </div>
        <div>
          <label htmlFor="pdm-eco-item-entity" className="block text-[11px] text-[#525252] mb-1">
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
            className="h-8 w-full bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            <option value="">{listLoading ? '불러오는 중...' : options.length === 0 ? '대상 없음' : '대상 선택'}</option>
            {options.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="pdm-eco-item-from" className="block text-[11px] text-[#525252] mb-1">
            변경 전 개정
          </label>
          <select
            id="pdm-eco-item-from"
            data-testid="pdm-eco-item-from"
            disabled={!entityId || revisionsQuery.status === 'loading'}
            className="h-8 w-full bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            {releasedRevision ? (
              <option value={releasedRevision.revisionId}>
                {formatPdmRevisionLabel(releasedRevision.revisionLabel, releasedRevision.iteration)} ·{' '}
                {LIFECYCLE_LABELS[releasedRevision.state]}
              </option>
            ) : (
              <option value="">없음 (신규)</option>
            )}
          </select>
        </div>
        <div>
          <label htmlFor="pdm-eco-item-to" className="block text-[11px] text-[#525252] mb-1">
            변경 후 개정
          </label>
          <select
            id="pdm-eco-item-to"
            data-testid="pdm-eco-item-to"
            value={toRevisionId}
            disabled={!entityId || revisionsQuery.status === 'loading'}
            onChange={(e) => setToRevisionId(e.target.value)}
            className="h-8 w-full bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            <option value="">{revisionsQuery.status === 'loading' ? '불러오는 중...' : '개정 선택'}</option>
            {(revisionsQuery.data ?? []).map((rev) => (
              <option key={rev.revisionId} value={rev.revisionId}>
                {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
              </option>
            ))}
          </select>
        </div>
      </div>
      <ErrorBanner error={toDisplayError(revisionsQuery.error)} />
      <div className="flex justify-end">
        <Button
          variant="tertiary"
          size="sm"
          data-testid="pdm-eco-item-add-btn"
          disabled={!entityId || !toRevisionId || listLoading}
          onClick={add}
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          대상 추가
        </Button>
      </div>
    </div>
  );
};

const EcoSubmitModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scoped: PdmScope;
  ecoId: string;
  baseVersion: number | null;
  /** baseVersion을 다시 읽는 중. 낡은 버전으로 보내지 않게 상신을 막는다. */
  reloading: boolean;
  onStale: () => Promise<void>;
  onSubmitted: () => Promise<void> | void;
}> = ({ open, onClose, scoped, ecoId, baseVersion, reloading, onStale, onSubmitted }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const { selectable, memberLabel, rechooseMessage, recheckAfter } = useMemberChoices();
  const [selected, setSelected] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const membersQuery = useScopedQuery<PdmItemsResponse<PdmMember>>({
    scopeId: scoped.id,
    targetId: 'eco-approvers',
    enabled: open,
    load: (ctx) => pdmApi.listScopeMembers(scoped.id, ctx),
  });
  const submitMutation = useScopedMutation<EcoSubmit, PdmWriteResponse<Eco>>({
    scopeId: scoped.id,
    targetId: `eco-submit:${ecoId}`,
    send: (payload, version, ctx) => pdmApi.submitEco(scoped.id, ecoId, payload, version, ctx),
  });

  useEffect(() => {
    setSelected([]);
    setFormError(null);
    if (!open) submitMutation.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionEpoch, ecoId]);

  const approvers = selectable(
    (membersQuery.data?.items ?? []).filter((m) => m.role === 'APPROVER'),
    ...selected,
  );
  const rechooseApprovers = rechooseMessage(selected);

  const submit = async () => {
    setFormError(null);
    if (baseVersion === null) {
      setFormError('ECO를 다시 조회한 뒤 시도하세요.');
      return;
    }
    if (selected.length === 0) {
      setFormError('결재자를 한 명 이상 선택하세요.');
      return;
    }
    const outcome = await submitMutation.run({ approverIds: selected }, baseVersion);
    if (outcome.kind === 'applied') {
      await onSubmitted();
    } else if (outcome.kind === 'failed') {
      recheckAfter(outcome.error);
      if (isStaleVersion(outcome.error)) await onStale();
    }
  };

  return (
    <Modal open={open} title="ECO 결재 상신" subtitle="지정된 APPROVER만 결재할 수 있으며 자기결재는 금지됩니다." onClose={onClose} testId="pdm-eco-submit-modal">
      <div className="space-y-4">
        <ErrorBanner error={toDisplayError(membersQuery.error)} onReload={() => void membersQuery.reload()} />
        <ErrorBanner error={toDisplayError(submitMutation.error)} />
        <ErrorBanner error={rechooseApprovers} />
        {formError && (
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-eco-submit-error">
            {formError}
          </p>
        )}
        <p className="text-xs text-[#525252]">
          상신하면 모든 대상이 IN_REVIEW로 동결되며, 반려·회수되면 DRAFT와 IN_WORK로 돌아갑니다.
        </p>
        {membersQuery.status === 'loading' ? (
          <LoadingState label="결재자 목록을 불러오는 중입니다..." />
        ) : approvers.length === 0 ? (
          <EmptyState title="지정 가능한 결재자가 없습니다." description="MANAGER가 범위 멤버를 APPROVER로 지정해야 합니다." />
        ) : (
          <ul className="border border-[#e0e0e0] divide-y divide-[#e0e0e0]" data-testid="pdm-eco-approver-list">
            {approvers.map((member) => {
              const self = member.userId === currentUser?.id;
              const checked = selected.includes(member.userId);
              return (
                <li key={member.userId} className="p-2.5 flex items-center justify-between gap-2">
                  <label htmlFor={`pdm-eco-approver-${member.userId}`} className="flex items-center gap-2 text-xs text-[#161616]">
                    <input
                      id={`pdm-eco-approver-${member.userId}`}
                      type="checkbox"
                      data-testid={`pdm-eco-approver-${member.userId}`}
                      checked={checked}
                      disabled={self}
                      onChange={(e) =>
                        setSelected((prev) =>
                          e.target.checked ? [...prev, member.userId] : prev.filter((id) => id !== member.userId),
                        )
                      }
                    />
                    <span>
                      {memberLabel(member)} ({member.userId})
                      {self ? ' · 자기결재 불가' : ''}
                    </span>
                  </label>
                  <span className="text-[11px] text-[#525252]">APPROVER</span>
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-[11px] text-[#525252]">
          {selected.length > 0
            ? `선택된 결재자: ${selected.map((id) => userDisplayName(id)).join(' → ')}`
            : '선택한 순서대로 순차 결재가 진행됩니다.'}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={submitMutation.pending || reloading || baseVersion === null || rechooseApprovers !== null}
            data-testid="pdm-eco-submit-confirm"
            onClick={() => void submit()}
          >
            {submitMutation.pending ? '상신 중...' : '결재 상신'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};

export default PdmEcoPage;
