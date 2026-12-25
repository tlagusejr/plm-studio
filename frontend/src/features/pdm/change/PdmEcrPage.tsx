import React, { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, CheckSquare, GitBranch, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  ECO_STATUS_LABELS,
  ECR_STATUS_LABELS,
  LIFECYCLE_LABELS,
  PDM_READONLY_REASON_LABELS,
} from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomSummary,
  BomUsage,
  EcoRevisionRef,
  Eco,
  Ecr,
  EcrCreate,
  EcrEcoCreate,
  EcrItem,
  EcrPut,
  EcrSubmit,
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

const TITLE_MAX = 255;
const REASON_MAX = 1000;

function ecrTone(status: Ecr['status']): BadgeTone {
  switch (status) {
    case 'DRAFT':
      return 'neutral';
    case 'IN_REVIEW':
      return 'warning';
    case 'APPROVED':
      return 'success';
  }
}

const ECR_SELECTION_KEYS = ['ecr'] as const;

export const PdmEcrPage: React.FC = () => {
  const scopeState = usePdmScope();
  useResetSelectionOnUserSwitch(ECR_SELECTION_KEYS);

  return (
    <div className="space-y-6" data-testid="pdm-ecr-page">
      <PdmScopeHeader
        scopeState={scopeState}
        title="변경 요청 (ECR)"
        description="발행된 개정을 왜 바꿔야 하는지 요청하고 결재합니다. 승인해도 개정은 바뀌지 않으며, 실제 변경과 발행은 연결한 ECO에서 합니다."
      />
      {scopeState.scope ? (
        <EcrWorkspace key={scopeState.scope.id} scope={scopeState.scope} />
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

type EcrListQuery = ReturnType<typeof useScopedQuery<PdmItemsResponse<Ecr>>>;

const EcrWorkspace: React.FC<{ scope: PdmScope }> = ({ scope }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scope, currentUser?.id), [scope, currentUser?.id]);
  const ecrParam = searchParams.get('ecr');
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => setCreateOpen(false), [sessionEpoch]);

  const listQuery = useScopedQuery<PdmItemsResponse<Ecr>>({
    scopeId: scope.id,
    targetId: 'ecrs',
    load: (ctx) => pdmApi.listEcrs(scope.id, ctx),
  });
  const ecrs = listQuery.data?.items ?? [];

  const selectEcr = (ecrId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('ecr', ecrId);
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-[#e0e0e0] bg-white min-w-0" aria-label="ECR 목록">
        <div className="p-3 border-b border-[#e0e0e0] bg-[#f4f4f4] flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#161616]">ECR 목록</h2>
          <div className="flex items-center gap-2">
            <Button variant="tertiary" size="sm" data-testid="pdm-ecr-list-refresh" onClick={() => void listQuery.reload()}>
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              새로고침
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="pdm-open-create-ecr-btn"
              disabled={!permissions.canEdit || listQuery.status !== 'ready'}
              disabledReason={
                !permissions.canEdit ? 'EDITOR 또는 MANAGER만 ECR을 만들 수 있습니다.' : '목록을 불러온 뒤 만들 수 있습니다.'
              }
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              새 ECR
            </Button>
          </div>
        </div>
        {!permissions.canEdit && (
          <p className="p-3 text-[11px] text-[#525252] border-b border-[#e0e0e0]" data-testid="pdm-ecr-readonly-note">
            현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. ECR 작성·상신은 EDITOR·MANAGER가 소유자일 때만 할 수 있습니다.
          </p>
        )}
        <ErrorBanner error={toDisplayError(listQuery.error)} onReload={() => void listQuery.reload()} />
        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="ECR 목록을 불러오는 중입니다..." />
          </div>
        ) : ecrs.length === 0 ? (
          <div className="p-3">
            <EmptyState title="등록된 ECR이 없습니다." description="새 ECR로 변경이 필요한 이유와 대상을 요청하세요." />
          </div>
        ) : (
          <ul className="divide-y divide-[#e0e0e0]" data-testid="pdm-ecr-list">
            {ecrs.map((ecr) => {
              const selected = ecr.id === ecrParam;
              return (
                <li key={ecr.id}>
                  <button
                    type="button"
                    data-testid={`pdm-ecr-row-${ecr.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => selectEcr(ecr.id)}
                    className={`w-full text-left p-3 space-y-1 transition-colors ${
                      selected ? 'bg-[#edf5ff] border-l-4 border-l-[#0f62fe]' : 'bg-white hover:bg-[#f4f4f4]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-[#161616] break-all">{ecr.number}</span>
                      <StatusBadge tone={ecrTone(ecr.status)} label={ECR_STATUS_LABELS[ecr.status]} />
                    </div>
                    <p className="text-xs text-[#161616]">{ecr.title}</p>
                    <p className="text-[11px] text-[#525252]">
                      초안 개정 {ecr.draftRevision} · 대상 {ecr.items.length}건 · 소유자 {userDisplayName(ecr.ownerId)}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="xl:col-span-8 border border-[#e0e0e0] bg-white p-4 min-w-0" aria-label="ECR 상세">
        {ecrParam ? (
          <EcrDetailPanel scoped={scope} ecrId={ecrParam} listQuery={listQuery} />
        ) : (
          <EmptyState title="ECR을 선택하세요." description="왼쪽 목록에서 ECR을 선택하면 초안 편집·상신·ECO 생성을 할 수 있습니다." />
        )}
      </section>

      <CreateEcrModal
        key={sessionEpoch}
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        scope={scope}
        baseVersion={listQuery.status === 'ready' ? (listQuery.data?.scopeVersion ?? null) : null}
        onStale={() => void listQuery.reload()}
        onCreated={(ecr) => {
          setCreateOpen(false);
          selectEcr(ecr.id);
          void listQuery.reload();
        }}
      />
    </div>
  );
};

const CreateEcrModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  baseVersion: number | null;
  onStale: () => void;
  onCreated: (ecr: Ecr) => void;
}> = ({ open, onClose, scope, baseVersion, onStale, onCreated }) => {
  const [number, setNumber] = useState('');
  const [title, setTitle] = useState('');
  const [reason, setReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const create = useScopedMutation<EcrCreate, PdmWriteResponse<Ecr>>({
    scopeId: scope.id,
    targetId: 'ecr-create',
    send: (payload, version, ctx) => pdmApi.createEcr(scope.id, payload, version, ctx),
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
    const error =
      validateRequiredText(number, 'ECR 번호', 64) ??
      validateRequiredText(title, '제목', TITLE_MAX) ??
      validateRequiredText(reason, '요청 사유', REASON_MAX);
    if (error) {
      setFormError(error);
      return;
    }
    const outcome = await create.run({ number: number.trim(), title: title.trim(), reason: reason.trim() }, baseVersion);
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
    <Modal open={open} title="새 ECR" subtitle={scope.name} onClose={onClose} testId="pdm-create-ecr-modal">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <ErrorBanner error={toDisplayError(create.error)} />
        {formError && (
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-create-ecr-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-ecr-number-input" className="block text-xs font-semibold text-[#161616] mb-1">
            ECR 번호
          </label>
          <input
            id="pdm-ecr-number-input"
            data-testid="pdm-ecr-number-input"
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            className="carbon-input font-mono-num"
            placeholder="예: ECR-1001"
            autoComplete="off"
          />
        </div>
        <div>
          <label htmlFor="pdm-ecr-title-input" className="block text-xs font-semibold text-[#161616] mb-1">
            제목
          </label>
          <input
            id="pdm-ecr-title-input"
            data-testid="pdm-ecr-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="carbon-input"
            placeholder="예: 플레이트 강도 보강 요청"
            autoComplete="off"
          />
        </div>
        <div>
          <label htmlFor="pdm-ecr-reason-input" className="block text-xs font-semibold text-[#161616] mb-1">
            요청 사유 (필수, {REASON_MAX}자 이하)
          </label>
          <textarea
            id="pdm-ecr-reason-input"
            data-testid="pdm-ecr-reason-input"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="carbon-input"
          />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" size="md" type="submit" disabled={create.pending} data-testid="pdm-create-ecr-submit">
            {create.pending ? '만드는 중...' : 'ECR 만들기'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

interface EcrDraftValue {
  title: string;
  reason: string;
  items: EcrItem[];
}

function toDraftValue(ecr: Ecr): EcrDraftValue {
  return { title: ecr.title, reason: ecr.reason, items: ecr.items };
}

function formatRevisionRef(ref: EcoRevisionRef): string {
  return `${formatPdmRevisionLabel(ref.revisionLabel, ref.iteration)} · ${LIFECYCLE_LABELS[ref.state]}`;
}

const EcrDetailPanel: React.FC<{ scoped: PdmScope; ecrId: string; listQuery: EcrListQuery }> = ({
  scoped,
  ecrId,
  listQuery,
}) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const targetId = `ecr:${ecrId}`;
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [ecoOpen, setEcoOpen] = useState(false);

  useEffect(() => {
    setValidationError(null);
    setDiscardOpen(false);
    setSubmitOpen(false);
    setEcoOpen(false);
  }, [scoped.id, ecrId, sessionEpoch]);

  const detailQuery = useScopedQuery<{ scopeVersion: number; item: Ecr }>({
    scopeId: scoped.id,
    targetId,
    load: (ctx) => pdmApi.getEcr(scoped.id, ecrId, ctx),
  });
  const item = detailQuery.data?.item ?? null;
  // 재조회 중이거나 재조회에 실패한 화면의 버전으로는 상태를 바꾸지 않는다.
  const fresh = detailQuery.status === 'ready';
  const editable = !!item && permissions.canEditDraft(item.ownerId) && item.status === 'DRAFT';
  const lockedReason = !item
    ? null
    : !permissions.canEdit
      ? 'ROLE'
      : item.status !== 'DRAFT'
        ? item.status
        : !permissions.isOwner(item.ownerId)
          ? 'NOT_OWNER'
          : null;

  const snapshot =
    editable && detailQuery.data ? { value: toDraftValue(detailQuery.data.item), version: detailQuery.data.scopeVersion } : null;
  const draft = useVersionedDraft<EcrDraftValue>({ scopeId: scoped.id, targetId, snapshot });
  const reloadBoth = async () => {
    await detailQuery.reload();
    await listQuery.reload();
  };
  const save = useScopedMutation<EcrPut, PdmWriteResponse<Ecr>>({
    scopeId: scoped.id,
    targetId,
    send: (payload, version, ctx) => pdmApi.putEcr(scoped.id, ecrId, payload, version, ctx),
    onLateScopeChange: () => void reloadBoth(),
  });

  const stale = isStaleVersion(save.error);
  const conflict = draftConflict(stale, draft.remote);
  const validationSummary = validationError ?? (save.error && !stale ? toDisplayError(save.error) : null);

  const submitSave = async () => {
    setValidationError(null);
    if (!draft.value) return;
    const error =
      validateRequiredText(draft.value.title, '제목', TITLE_MAX) ??
      validateRequiredText(draft.value.reason, '요청 사유', REASON_MAX);
    if (error) {
      setValidationError(error);
      return;
    }
    const submitted = draft.submission();
    if (!submitted) return;
    const outcome = await save.run(
      {
        title: submitted.value.title.trim(),
        reason: submitted.value.reason.trim(),
        items: submitted.value.items.map((entry) => ({
          entityType: entry.entityType,
          entityId: entry.entityId,
          revisionId: entry.revision.revisionId,
        })),
      },
      submitted.baseVersion,
    );
    if (outcome.kind === 'applied') {
      draft.markSaved(submitted, { value: toDraftValue(outcome.result.result), version: outcome.result.scopeVersion });
      await reloadBoth();
    } else if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
      await detailQuery.reload();
    }
  };

  const addItem = (input: EcrItem): string | null => {
    if (!draft.value) return '초안을 불러오는 중입니다.';
    if (draft.value.items.some((it) => it.entityType === input.entityType && it.entityId === input.entityId)) {
      return '같은 유형·대상은 한 ECR에 한 번만 담을 수 있습니다.';
    }
    draft.edit((cur) => ({ ...cur, items: [...cur.items, input] }));
    return null;
  };

  const canSubmit =
    fresh && editable && !!draft.value && !draft.dirty && !conflict && draft.value.items.length > 0 && !save.pending;
  const submitDisabledReason = !editable
    ? '소유자만 DRAFT ECR을 상신할 수 있습니다.'
    : draft.dirty
      ? '먼저 초안을 저장하세요.'
      : conflict
        ? '충돌을 먼저 해결하세요.'
        : draft.value && draft.value.items.length === 0
          ? '변경 대상을 한 건 이상 추가하세요.'
          : !fresh
            ? '최신 내용을 불러온 뒤 상신하세요.'
            : undefined;
  const canCreateEco = !!item && item.status === 'APPROVED' && !item.ecoId && permissions.canEdit;

  if (detailQuery.status === 'loading') {
    return (
      <div data-testid="pdm-ecr-detail">
        <LoadingState label="ECR 상세를 불러오는 중입니다..." />
      </div>
    );
  }
  if (!item) {
    return (
      <div className="space-y-3" data-testid="pdm-ecr-detail">
        <ErrorBanner error={toDisplayError(detailQuery.error)} onReload={() => void detailQuery.reload()} />
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="pdm-ecr-detail">
      <ErrorBanner error={toDisplayError(detailQuery.error)} onReload={() => void detailQuery.reload()} />
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e0e0e0] pb-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-num text-sm font-semibold text-[#161616] break-all">{item.number}</span>
            <StatusBadge tone={ecrTone(item.status)} label={ECR_STATUS_LABELS[item.status]} />
            <span className="text-xs text-[#525252]" data-testid="pdm-ecr-draft-revision">
              초안 개정 {item.draftRevision}
            </span>
          </div>
          <h2 className="text-lg font-semibold text-[#161616] mt-1">{item.title}</h2>
          <p className="text-xs text-[#525252] mt-1">
            소유자 {userDisplayName(item.ownerId)} · 대상 {item.items.length}건
          </p>
          <div className="flex flex-wrap items-center gap-3 mt-2 text-xs">
            {item.lastApprovalId && (
              <Link
                to={`/approvals?box=sent&id=${encodeURIComponent(item.lastApprovalId)}`}
                className="text-[#0f62fe] hover:underline inline-flex items-center gap-1"
                data-testid="pdm-ecr-approval-link"
              >
                결재 요청 {item.lastApprovalId.slice(0, 8)} · 공통 결재함에서 보기
                <ArrowRight className="w-3 h-3" aria-hidden="true" />
              </Link>
            )}
            {item.ecoId && (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Link
                  to={`/pdm/eco?scope=${encodeURIComponent(scoped.id)}&eco=${encodeURIComponent(item.ecoId)}`}
                  className="text-[#0f62fe] hover:underline inline-flex items-center gap-1"
                  data-testid="pdm-ecr-eco-link"
                >
                  연결 ECO {item.ecoNumber}
                  <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </Link>
                {item.ecoStatus && (
                  <span data-testid="pdm-ecr-eco-status">ECO 상태: {ECO_STATUS_LABELS[item.ecoStatus]}</span>
                )}
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="tertiary" size="sm" data-testid="pdm-ecr-refresh-btn" onClick={() => void reloadBoth()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            다시 조회
          </Button>
          {item.status === 'DRAFT' && detailQuery.data && (
            <PdmOwnerChange
              scoped={scoped}
              entityType="ECR"
              entityId={ecrId}
              ownerId={item.ownerId}
              version={detailQuery.data.scopeVersion}
              disabledReason={draft.dirty ? '저장하지 않은 초안을 먼저 저장하거나 버리세요.' : undefined}
              onChanged={reloadBoth}
            />
          )}
          {item.status === 'DRAFT' && (
            <Button
              variant="primary"
              size="sm"
              data-testid="pdm-ecr-submit-btn"
              disabled={!canSubmit}
              disabledReason={submitDisabledReason}
              onClick={() => setSubmitOpen(true)}
            >
              <CheckSquare className="w-3.5 h-3.5" aria-hidden="true" />
              결재 상신
            </Button>
          )}
          {canCreateEco && (
            <Button
              variant="primary"
              size="sm"
              data-testid="pdm-ecr-create-eco-btn"
              disabled={!fresh}
              disabledReason="최신 내용을 불러온 뒤 만들 수 있습니다."
              onClick={() => setEcoOpen(true)}
            >
              <GitBranch className="w-3.5 h-3.5" aria-hidden="true" />
              ECO 만들기
            </Button>
          )}
        </div>
      </div>

      {lockedReason && (
        <p
          className="border border-[#e0e0e0] border-l-4 border-l-[#8d8d8d] bg-[#f4f4f4] px-3 py-2 text-xs text-[#161616]"
          data-testid="pdm-ecr-readonly-reason"
        >
          편집 읽기 전용 —{' '}
          {lockedReason === 'ROLE'
            ? `${PDM_READONLY_REASON_LABELS.ROLE} (현재 역할: ${permissions.role ?? '비멤버'})`
            : lockedReason === 'NOT_OWNER'
              ? PDM_READONLY_REASON_LABELS.NOT_OWNER
              : lockedReason === 'IN_REVIEW'
                ? '결재 중인 ECR은 편집할 수 없습니다.'
                : '승인된 ECR은 변경할 수 없습니다.'}
        </p>
      )}

      {editable && draft.value && draft.baseVersion !== null ? (
        <form
          className="border border-[#e0e0e0] p-3 space-y-3 bg-[#fcfcfc]"
          onSubmit={(e) => {
            e.preventDefault();
            void submitSave();
          }}
          data-testid="pdm-ecr-edit-form"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-[#161616]">ECR 초안 편집</h3>
            <div className="flex items-center gap-2 text-xs text-[#525252]" role="status" aria-live="polite">
              {draft.dirty && <span data-testid="pdm-ecr-dirty-indicator">수정됨</span>}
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
            <label htmlFor="pdm-ecr-edit-title" className="block text-xs font-semibold text-[#161616] mb-1">
              제목
            </label>
            <input
              id="pdm-ecr-edit-title"
              data-testid="pdm-ecr-edit-title"
              value={draft.value.title}
              onChange={(e) => {
                const value = e.target.value;
                draft.edit((cur) => ({ ...cur, title: value }));
              }}
              className="carbon-input"
            />
          </div>
          <div>
            <label htmlFor="pdm-ecr-edit-reason" className="block text-xs font-semibold text-[#161616] mb-1">
              요청 사유 (필수)
            </label>
            <textarea
              id="pdm-ecr-edit-reason"
              data-testid="pdm-ecr-edit-reason"
              rows={3}
              value={draft.value.reason}
              onChange={(e) => {
                const value = e.target.value;
                draft.edit((cur) => ({ ...cur, reason: value }));
              }}
              className="carbon-input"
            />
          </div>

          <section className="space-y-2" aria-label="ECR 변경 대상">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-[#161616]">변경 요청 대상 (발행된 개정)</h4>
              <span className="text-[11px] text-[#525252]">대상 {draft.value.items.length}건</span>
            </div>
            {draft.value.items.length === 0 ? (
              <p className="text-xs text-[#525252] border border-[#e0e0e0] p-3 bg-[#f4f4f4]">
                아직 대상이 없습니다. 아래에서 발행된 품목·BOM·문서 개정을 추가하세요.
              </p>
            ) : (
              <ul className="divide-y divide-[#e0e0e0] border border-[#e0e0e0]" data-testid="pdm-ecr-item-list">
                {draft.value.items.map((entry, index) => (
                  <li
                    key={`${entry.entityType}:${entry.entityId}`}
                    className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <p className="font-medium text-[#161616] min-w-0">
                      <span className="font-mono-num mr-1.5">{entry.usage ?? entry.entityType}</span>
                      <span className="font-mono-num">{entry.number}</span> <span>{entry.name}</span>{' '}
                      <span className="text-[#525252]">{formatRevisionRef(entry.revision)}</span>
                    </p>
                    <Button
                      variant="danger"
                      size="sm"
                      data-testid={`pdm-ecr-item-remove-${index}`}
                      onClick={() => draft.edit((cur) => ({ ...cur, items: cur.items.filter((_, i) => i !== index) }))}
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      제거
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <EcrItemPicker scoped={scoped} onAdd={addItem} />
          </section>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              type="submit"
              data-testid="pdm-ecr-save-btn"
              disabled={!draft.dirty || save.pending || !!conflict}
              disabledReason={conflict ? '충돌을 먼저 해결하세요.' : !draft.dirty ? '변경된 내용이 없습니다.' : undefined}
            >
              {save.pending ? '저장 중...' : '초안 저장'}
            </Button>
            <Button
              variant="tertiary"
              size="sm"
              data-testid="pdm-ecr-discard-btn"
              disabled={!draft.dirty || save.pending}
              onClick={() => setDiscardOpen(true)}
            >
              변경 버리기
            </Button>
          </div>
        </form>
      ) : (
        <section className="space-y-2" aria-label="ECR 내용">
          <h3 className="text-sm font-semibold text-[#161616]">ECR 내용</h3>
          <p className="text-xs text-[#525252] whitespace-pre-wrap" data-testid="pdm-ecr-reason">
            {item.reason}
          </p>
          {item.items.length === 0 ? (
            <EmptyState title="변경 요청 대상이 없습니다." />
          ) : (
            <TableScroll label="ECR 대상 표" className="border border-[#e0e0e0]" data-testid="pdm-ecr-items-table">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-[#f4f4f4] border-b border-[#e0e0e0] text-[#525252]">
                    <th className="py-2 px-3 font-semibold">유형</th>
                    <th className="py-2 px-3 font-semibold">번호</th>
                    <th className="py-2 px-3 font-semibold">이름</th>
                    <th className="py-2 px-3 font-semibold">요청 대상 개정</th>
                  </tr>
                </thead>
                <tbody>
                  {item.items.map((entry) => (
                    <tr key={`${entry.entityType}:${entry.entityId}`} className="border-b border-[#e0e0e0]">
                      <td className="py-2 px-3 font-mono-num">{entry.usage ?? entry.entityType}</td>
                      <td className="cell-number py-2 px-3 font-mono-num">{entry.number}</td>
                      <td className="cell-name py-2 px-3">{entry.name}</td>
                      <td className="py-2 px-3 whitespace-nowrap">{formatRevisionRef(entry.revision)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </section>
      )}

      <Modal open={discardOpen} title="변경 내용을 버릴까요?" onClose={() => setDiscardOpen(false)} testId="pdm-ecr-discard-modal">
        <p className="text-sm text-[#161616]">저장하지 않은 ECR 초안 변경을 버리고 최신 서버 내용으로 되돌립니다.</p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={() => setDiscardOpen(false)}>
            취소
          </Button>
          <Button
            variant="danger"
            size="md"
            data-testid="pdm-ecr-discard-confirm"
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

      <EcrSubmitModal
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        scoped={scoped}
        ecrId={ecrId}
        baseVersion={fresh ? (detailQuery.data?.scopeVersion ?? null) : null}
        onRejected={reloadBoth}
        onSubmitted={async () => {
          setSubmitOpen(false);
          await reloadBoth();
        }}
      />

      <EcoFromEcrModal
        open={ecoOpen}
        onClose={() => setEcoOpen(false)}
        scoped={scoped}
        ecrId={ecrId}
        baseVersion={fresh ? (detailQuery.data?.scopeVersion ?? null) : null}
        onRejected={reloadBoth}
        onCreated={async () => {
          setEcoOpen(false);
          await reloadBoth();
        }}
      />
    </div>
  );
};

const EcrItemPicker: React.FC<{ scoped: PdmScope; onAdd: (input: EcrItem) => string | null }> = ({ scoped, onAdd }) => {
  const [entityType, setEntityType] = useState<'PART' | 'BOM' | 'DOCUMENT'>('PART');
  const [entityId, setEntityId] = useState('');
  const [revisionId, setRevisionId] = useState('');
  const [pickerError, setPickerError] = useState<string | null>(null);

  const partsQuery = useScopedQuery<PdmItemsResponse<Part>>({
    scopeId: scoped.id,
    targetId: 'ecr-picker-parts',
    enabled: entityType === 'PART',
    load: (ctx) => pdmApi.listParts(scoped.id, '', ctx),
  });
  const bomsQuery = useScopedQuery<PdmItemsResponse<BomSummary>>({
    scopeId: scoped.id,
    targetId: 'ecr-picker-boms',
    enabled: entityType === 'BOM',
    load: (ctx) => pdmApi.listBoms(scoped.id, null, ctx, 'ALL'),
  });
  const docsQuery = useScopedQuery<PdmItemsResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: 'ecr-picker-docs',
    enabled: entityType === 'DOCUMENT',
    load: (ctx) => pdmApi.listDocuments(scoped.id, '', ctx),
  });
  const revisionsQuery = useScopedQuery<PdmRevisionView[]>({
    scopeId: scoped.id,
    targetId: `ecr-picker-rev:${entityType}:${entityId || 'none'}`,
    enabled: !!entityId,
    load: async (ctx): Promise<PdmRevisionView[]> => {
      if (entityType === 'PART') return (await pdmApi.listPartRevisions(scoped.id, entityId, ctx)).items;
      if (entityType === 'BOM') return (await pdmApi.listBomRevisions(scoped.id, entityId, ctx)).items;
      return (await pdmApi.listDocumentVersions(scoped.id, entityId, ctx)).items.map((v) => v.revision);
    },
  });
  const released = useMemo(
    () => (revisionsQuery.data ?? []).filter((rev) => rev.state === 'RELEASED'),
    [revisionsQuery.data],
  );
  const selectedRevision = released.find((rev) => rev.revisionId === revisionId) ?? released[0] ?? null;

  const listQuery = entityType === 'PART' ? partsQuery : entityType === 'BOM' ? bomsQuery : docsQuery;
  const options: Array<{ id: string; number: string; name: string; usage?: BomUsage }> =
    entityType === 'PART'
      ? (partsQuery.data?.items ?? []).map((p) => ({ id: p.id, number: p.number, name: p.name }))
      : entityType === 'BOM'
        ? (bomsQuery.data?.items ?? []).map((b) => ({ id: b.id, number: b.rootPartNumber, name: b.rootPartName, usage: b.usage }))
        : (docsQuery.data?.items ?? []).map((d) => ({ id: d.id, number: d.number, name: d.title }));
  const listLoading = listQuery.status === 'loading';

  const add = () => {
    setPickerError(null);
    const target = options.find((option) => option.id === entityId);
    if (!target || !selectedRevision) {
      setPickerError('대상과 발행된 개정을 선택하세요.');
      return;
    }
    const error = onAdd({
      entityType,
      entityId,
      usage: target.usage ?? null,
      number: target.number,
      name: target.name,
      revision: {
        revisionId: selectedRevision.revisionId,
        revisionLabel: selectedRevision.revisionLabel,
        iteration: selectedRevision.iteration,
        state: selectedRevision.state,
      },
    });
    if (error) setPickerError(error);
  };

  return (
    <div className="border border-[#e0e0e0] bg-[#f4f4f4] p-3 space-y-2" data-testid="pdm-ecr-item-picker">
      <p className="text-xs font-semibold text-[#161616]">대상 추가</p>
      <ErrorBanner error={toDisplayError(listQuery.error)} onReload={() => void listQuery.reload()} />
      {pickerError && (
        <p role="alert" data-testid="pdm-ecr-picker-error" className="text-xs text-[#da1e28]">
          {pickerError}
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label htmlFor="pdm-ecr-item-type" className="block text-[11px] text-[#525252] mb-1">
            유형
          </label>
          <select
            id="pdm-ecr-item-type"
            data-testid="pdm-ecr-item-type"
            value={entityType}
            onChange={(e) => {
              setEntityType(e.target.value as 'PART' | 'BOM' | 'DOCUMENT');
              setEntityId('');
              setRevisionId('');
              setPickerError(null);
            }}
            className="h-8 w-full bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            <option value="PART">PART · 품목</option>
            <option value="BOM">BOM · BOM 개정</option>
            <option value="DOCUMENT">DOCUMENT · 문서</option>
          </select>
        </div>
        <div>
          <label htmlFor="pdm-ecr-item-entity" className="block text-[11px] text-[#525252] mb-1">
            대상
          </label>
          <select
            id="pdm-ecr-item-entity"
            data-testid="pdm-ecr-item-entity"
            value={entityId}
            disabled={listLoading}
            onChange={(e) => {
              setEntityId(e.target.value);
              setRevisionId('');
              setPickerError(null);
            }}
            className="h-8 w-full bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            <option value="">{listLoading ? '불러오는 중...' : options.length === 0 ? '대상 없음' : '대상 선택'}</option>
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.usage && `${option.usage} · `}
                {option.number} — {option.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="pdm-ecr-item-revision" className="block text-[11px] text-[#525252] mb-1">
            발행된 개정
          </label>
          <select
            id="pdm-ecr-item-revision"
            data-testid="pdm-ecr-item-revision"
            value={selectedRevision?.revisionId ?? ''}
            disabled={!entityId || released.length === 0}
            onChange={(e) => setRevisionId(e.target.value)}
            className="h-8 w-full bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            {released.length === 0 && (
              <option value="">
                {!entityId ? '대상을 먼저 선택' : revisionsQuery.status === 'loading' ? '불러오는 중...' : '발행된 개정 없음'}
              </option>
            )}
            {released.map((rev) => (
              <option key={rev.revisionId} value={rev.revisionId}>
                {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
              </option>
            ))}
          </select>
        </div>
      </div>
      <ErrorBanner error={toDisplayError(revisionsQuery.error)} onReload={() => void revisionsQuery.reload()} />
      <div className="flex justify-end">
        <Button
          variant="tertiary"
          size="sm"
          data-testid="pdm-ecr-item-add-btn"
          disabled={!entityId || !selectedRevision || listLoading}
          onClick={add}
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          대상 추가
        </Button>
      </div>
    </div>
  );
};

const EcrSubmitModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scoped: PdmScope;
  ecrId: string;
  baseVersion: number | null;
  onRejected: () => Promise<void>;
  onSubmitted: () => Promise<void>;
}> = ({ open, onClose, scoped, ecrId, baseVersion, onRejected, onSubmitted }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const { selectable, memberLabel, rechooseMessage, recheckAfter } = useMemberChoices();
  const [selected, setSelected] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const membersQuery = useScopedQuery<PdmItemsResponse<PdmMember>>({
    scopeId: scoped.id,
    targetId: 'ecr-approvers',
    enabled: open,
    load: (ctx) => pdmApi.listScopeMembers(scoped.id, ctx),
  });
  const mutation = useScopedMutation<EcrSubmit, PdmWriteResponse<Ecr>>({
    scopeId: scoped.id,
    targetId: `ecr-submit:${ecrId}`,
    send: (payload, version, ctx) => pdmApi.submitEcr(scoped.id, ecrId, payload, version, ctx),
    onLateScopeChange: () => void onRejected(),
  });

  useEffect(() => {
    setSelected([]);
    setFormError(null);
    if (!open) mutation.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionEpoch, ecrId]);

  const approvers = selectable(
    (membersQuery.data?.items ?? []).filter((m) => m.role === 'APPROVER'),
    ...selected,
  );
  const rechooseApprovers = rechooseMessage(selected);

  const submit = async () => {
    setFormError(null);
    if (baseVersion === null) {
      setFormError('ECR을 다시 조회한 뒤 시도하세요.');
      return;
    }
    if (selected.length === 0) {
      setFormError('결재자를 한 명 이상 선택하세요.');
      return;
    }
    const outcome = await mutation.run({ approverIds: selected }, baseVersion);
    if (outcome.kind === 'applied') await onSubmitted();
    else if (outcome.kind === 'failed') {
      recheckAfter(outcome.error);
      await onRejected();
    }
  };

  return (
    <Modal open={open} title="ECR 결재 상신" subtitle="지정된 APPROVER만 결재할 수 있으며 자기결재는 금지됩니다." onClose={onClose} testId="pdm-ecr-submit-modal">
      <div className="space-y-4">
        <ErrorBanner error={toDisplayError(membersQuery.error)} onReload={() => void membersQuery.reload()} />
        <ErrorBanner error={toDisplayError(mutation.error)} />
        <ErrorBanner error={rechooseApprovers} />
        {formError && (
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-ecr-submit-error">
            {formError}
          </p>
        )}
        <p className="text-xs text-[#525252]">
          승인해도 대상 개정은 바뀌지 않습니다. 반려·회수되면 DRAFT로 돌아가고 초안 개정 번호가 1 오릅니다.
        </p>
        {membersQuery.status === 'loading' ? (
          <LoadingState label="결재자 목록을 불러오는 중입니다..." />
        ) : approvers.length === 0 ? (
          <EmptyState title="지정 가능한 결재자가 없습니다." description="MANAGER가 범위 멤버를 APPROVER로 지정해야 합니다." />
        ) : (
          <ul className="border border-[#e0e0e0] divide-y divide-[#e0e0e0]">
            {approvers.map((member) => {
              const self = member.userId === currentUser?.id;
              return (
                <li key={member.userId} className="p-2.5">
                  <label htmlFor={`pdm-ecr-approver-${member.userId}`} className="flex items-center gap-2 text-xs text-[#161616]">
                    <input
                      id={`pdm-ecr-approver-${member.userId}`}
                      type="checkbox"
                      data-testid={`pdm-ecr-approver-${member.userId}`}
                      checked={selected.includes(member.userId)}
                      disabled={self}
                      onChange={(e) =>
                        setSelected((prev) =>
                          e.target.checked ? [...prev, member.userId] : prev.filter((id) => id !== member.userId),
                        )
                      }
                    />
                    <span>
                      {memberLabel(member)}
                      {self ? ' · 자기결재 불가' : ''}
                    </span>
                  </label>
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
            disabled={mutation.pending || baseVersion === null || rechooseApprovers !== null}
            data-testid="pdm-ecr-submit-confirm"
            onClick={() => void submit()}
          >
            {mutation.pending ? '상신 중...' : '결재 상신'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};

const EcoFromEcrModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scoped: PdmScope;
  ecrId: string;
  baseVersion: number | null;
  onRejected: () => Promise<void>;
  onCreated: () => Promise<void>;
}> = ({ open, onClose, scoped, ecrId, baseVersion, onRejected, onCreated }) => {
  const { sessionEpoch } = useSession();
  const [number, setNumber] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const mutation = useScopedMutation<EcrEcoCreate, PdmWriteResponse<Eco>>({
    scopeId: scoped.id,
    targetId: `ecr-eco:${ecrId}`,
    send: (payload, version, ctx) => pdmApi.createEcoFromEcr(scoped.id, ecrId, payload, version, ctx),
    onLateScopeChange: () => void onRejected(),
  });

  useEffect(() => {
    setNumber('');
    setFormError(null);
    if (!open) mutation.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionEpoch, ecrId]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (baseVersion === null) {
      setFormError('ECR을 다시 조회한 뒤 시도하세요.');
      return;
    }
    const error = validateRequiredText(number, 'ECO 번호', 60);
    if (error) {
      setFormError(error);
      return;
    }
    const outcome = await mutation.run({ number: number.trim() }, baseVersion);
    if (outcome.kind === 'applied') await onCreated();
    else if (outcome.kind === 'failed') await onRejected();
  };

  return (
    <Modal open={open} title="ECR에서 ECO 만들기" subtitle="제목과 사유를 복사한 빈 ECO 초안을 만듭니다." onClose={onClose} testId="pdm-ecr-eco-modal">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <ErrorBanner error={toDisplayError(mutation.error)} />
        {formError && (
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-ecr-eco-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-ecr-eco-number-input" className="block text-xs font-semibold text-[#161616] mb-1">
            ECO 번호
          </label>
          <input
            id="pdm-ecr-eco-number-input"
            data-testid="pdm-ecr-eco-number-input"
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            className="carbon-input font-mono-num"
            placeholder="예: ECO-1001"
            autoComplete="off"
          />
        </div>
        <p className="text-[11px] text-[#525252]">
          변경 대상과 새 개정은 자동으로 만들지 않습니다. ECO에서 새 개정을 대상으로 추가하세요.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" size="md" type="submit" disabled={mutation.pending || baseVersion === null} data-testid="pdm-ecr-eco-submit">
            {mutation.pending ? '만드는 중...' : 'ECO 만들기'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

export default PdmEcrPage;
