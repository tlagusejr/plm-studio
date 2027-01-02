import React, { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, CheckSquare, GitBranch, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  ECO_STATUS_LABELS,
  ECR_STATUS_LABELS,
  formatUtcDateTime,
  LIFECYCLE_LABELS,
  PDM_READONLY_REASON_LABELS,
} from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  EcoRevisionRef,
  Eco,
  Ecr,
  EcrCreate,
  EcrEcoCreate,
  EcrItem,
  EcrPut,
  PdmItemsResponse,
  PdmScope,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery } from '../../../hooks';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { AutoNumberButton } from '../common/AutoNumberButton';
import { PdmDiscardDraftModal, PdmDraftAlerts } from '../common/PdmDraftFeedback';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmReadError } from '../common/PdmReadError';
import { PdmScopeHeader } from '../common/PdmScopeHeader';
import { formatPdmRevisionLabel, isStaleVersion, toDisplayError, validateRequiredText } from '../common/pdmHelpers';
import { ecoUrl } from '../common/pdmLinks';
import { usePdmDraftSave } from '../common/usePdmDraftSave';
import { usePdmReadDenial } from '../common/usePdmReadDenial';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { useSavedUnread } from '../common/useSavedUnread';
import { PdmOwnerChange } from '../common/PdmOwnerChange';
import { ChangeSubmitModal } from './ChangeSubmitModal';
import { EcnDenial, useEcnReadAccess } from './ecnReadAccess';
import { useChangeTargets, type ChangeEntityType } from './useChangeTargets';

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
  const denial = usePdmReadDenial(scopeState, ECR_SELECTION_KEYS);

  return (
    <div className="space-y-6" data-testid="pdm-ecr-page">
      <PdmScopeHeader
        scopeState={{ ...scopeState, reloadScopes: denial.reloadScopes }}
        title="변경 요청 (ECR)"
        description="발행된 개정을 왜 바꿔야 하는지 요청하고 결재합니다. 승인해도 개정은 바뀌지 않으며, 실제 변경과 발행은 연결한 ECO에서 합니다."
      />
      {denial.hidden ? null : denial.error ? (
        <ErrorBanner error={denial.error} />
      ) : scopeState.scope ? (
        <EcnDenial.Provider value={denial.deny}>
          <EcrWorkspace key={scopeState.scope.id} scope={scopeState.scope} />
        </EcnDenial.Provider>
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
  const { hasUnsaved } = useUnsavedChanges();
  const ecrParam = searchParams.get('ecr');
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => setCreateOpen(false), [sessionEpoch]);

  const listQuery = useScopedQuery<PdmItemsResponse<Ecr>>({
    scopeId: scope.id,
    targetId: 'ecrs',
    load: (ctx) => pdmApi.listEcrs(scope.id, ctx),
  });
  useEcnReadAccess(listQuery.error);
  const ecrs = listQuery.data?.items ?? [];

  const selectEcr = (ecrId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('ecr', ecrId);
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-carbon-hairline bg-carbon-canvas min-w-0" aria-label="ECR 목록">
        <div className="p-3 border-b border-carbon-hairline bg-carbon-surface-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-carbon-ink">ECR 목록</h2>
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
          <p className="p-3 text-[11px] text-carbon-ink-muted border-b border-carbon-hairline" data-testid="pdm-ecr-readonly-note">
            현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. ECR 작성·상신은 EDITOR·MANAGER가 소유자일 때만 할 수 있습니다.
          </p>
        )}
        <PdmReadError query={listQuery} failed="ECR 목록을 불러오지 못했습니다." />
        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="ECR 목록을 불러오는 중입니다..." />
          </div>
        ) : listQuery.data === null ? null : ecrs.length === 0 ? (
          <div className="p-3">
            <EmptyState title="등록된 ECR이 없습니다." description="새 ECR로 변경이 필요한 이유와 대상을 요청하세요." />
          </div>
        ) : (
          <ul className="divide-y divide-carbon-hairline" data-testid="pdm-ecr-list">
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
                      selected ? 'bg-carbon-selected border-l-4 border-l-carbon-accent' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{ecr.number}</span>
                      <StatusBadge tone={ecrTone(ecr.status)} label={ECR_STATUS_LABELS[ecr.status]} />
                    </div>
                    <p className="text-xs text-carbon-ink">{ecr.title}</p>
                    <p className="text-[11px] text-carbon-ink-muted">
                      초안 개정 {ecr.draftRevision} · 대상 {ecr.items.length}건 · 소유자 {userDisplayName(ecr.ownerId)}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="xl:col-span-8 border border-carbon-hairline bg-carbon-canvas p-4 min-w-0" aria-label="ECR 상세">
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
          if (!hasUnsaved()) selectEcr(ecr.id);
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
          <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-create-ecr-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-ecr-number-input" className="block text-xs font-semibold text-carbon-ink mb-1">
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
          <AutoNumberButton
            target="ECR"
            scopeId={scope.id}
            value={number}
            onNumber={setNumber}
            testId="pdm-ecr-auto-number"
          />
        </div>
        <div>
          <label htmlFor="pdm-ecr-title-input" className="block text-xs font-semibold text-carbon-ink mb-1">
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
          <label htmlFor="pdm-ecr-reason-input" className="block text-xs font-semibold text-carbon-ink mb-1">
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
  const locale = useCurrentLocale();
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [ecoOpen, setEcoOpen] = useState(false);

  useEffect(() => {
    setSubmitOpen(false);
    setEcoOpen(false);
  }, [scoped.id, ecrId, sessionEpoch]);

  const detailQuery = useScopedQuery<{ scopeVersion: number; item: Ecr }>({
    scopeId: scoped.id,
    targetId,
    load: (ctx) => pdmApi.getEcr(scoped.id, ecrId, ctx),
  });
  useEcnReadAccess(detailQuery.error);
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

  const reloadBoth = async () => {
    await detailQuery.reload();
    await listQuery.reload();
  };
  const { unread: savedUnread, markSaved } = useSavedUnread(detailQuery);
  const reloadAfterWrite = async () => {
    markSaved();
    await reloadBoth();
  };
  // 불러오는 중에도 같은 자리에 그려 다시 시도 단추와 초점을 지킨다.
  const readError = <PdmReadError query={detailQuery} failed="ECR 상세를 불러오지 못했습니다." saved={savedUnread} />;
  const editor = usePdmDraftSave<Ecr, EcrDraftValue, EcrPut>({
    scopeId: scoped.id,
    targetId,
    detailQuery,
    editable,
    toValue: toDraftValue,
    validate: (value) =>
      validateRequiredText(value.title, '제목', TITLE_MAX) ?? validateRequiredText(value.reason, '요청 사유', REASON_MAX),
    toPayload: (value) => ({
      title: value.title.trim(),
      reason: value.reason.trim(),
      items: value.items.map((entry) => ({
        entityType: entry.entityType,
        entityId: entry.entityId,
        revisionId: entry.revision.revisionId,
      })),
    }),
    send: (payload, version, ctx) => pdmApi.putEcr(scoped.id, ecrId, payload, version, ctx),
    reloadAfterSave: reloadAfterWrite,
    onLateScopeChange: () => void reloadBoth(),
  });
  const { draft, conflict } = editor;

  const addItem = (input: EcrItem): string | null => {
    if (!draft.value) return '초안을 불러오는 중입니다.';
    if (draft.value.items.some((it) => it.entityType === input.entityType && it.entityId === input.entityId)) {
      return '같은 유형·대상은 한 ECR에 한 번만 담을 수 있습니다.';
    }
    draft.edit((cur) => ({ ...cur, items: [...cur.items, input] }));
    return null;
  };

  const canSubmit =
    fresh && editable && !!draft.value && !draft.dirty && !conflict && draft.value.items.length > 0 && !editor.pending;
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
        {readError}
        <LoadingState label="ECR 상세를 불러오는 중입니다..." />
      </div>
    );
  }
  if (!item) {
    return (
      <div className="space-y-3" data-testid="pdm-ecr-detail">
        {readError}
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="pdm-ecr-detail">
      {readError}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{item.number}</span>
            <StatusBadge tone={ecrTone(item.status)} label={ECR_STATUS_LABELS[item.status]} />
            <span className="text-xs text-carbon-ink-muted" data-testid="pdm-ecr-draft-revision">
              초안 개정 {item.draftRevision}
            </span>
          </div>
          <h2 className="text-lg font-semibold text-carbon-ink mt-1">{item.title}</h2>
          <p className="text-xs text-carbon-ink-muted mt-1">
            소유자 {userDisplayName(item.ownerId)} · 대상 {item.items.length}건
          </p>
          <div className="flex flex-wrap items-center gap-3 mt-2 text-xs">
            {item.lastApprovalId && (
              <Link
                to={`/approvals?box=sent&id=${encodeURIComponent(item.lastApprovalId)}`}
                className="text-carbon-accent hover:underline inline-flex items-center gap-1"
                data-testid="pdm-ecr-approval-link"
              >
                결재 요청 {item.lastApprovalId.slice(0, 8)} · 공통 결재함에서 보기
                <ArrowRight className="w-3 h-3" aria-hidden="true" />
              </Link>
            )}
            {item.ecoId && (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Link
                  to={ecoUrl(scoped.id, item.ecoId)}
                  className="text-carbon-accent hover:underline inline-flex items-center gap-1"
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
          {!!item.cancelledEcos?.length && (
            <p lang={locale} className="mt-2 flex flex-wrap items-center gap-2 text-xs text-carbon-ink-muted" data-testid="pdm-ecr-cancelled-ecos">
              {translate(locale, 'ecoCancel.previous')}
              {item.cancelledEcos.map((eco) => (
                <Link key={eco.ecoId} to={ecoUrl(scoped.id, eco.ecoId)} className="text-carbon-accent hover:underline font-mono-num">
                  {eco.ecoNumber} ({formatUtcDateTime(eco.cancelledAt)})
                </Link>
              ))}
            </p>
          )}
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
              onChanged={(saved) => (saved ? reloadAfterWrite() : reloadBoth())}
              onLateScopeChange={() => void reloadBoth()}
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
          className="border border-carbon-hairline border-l-4 border-l-carbon-hairline-control bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink"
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
          className="border border-carbon-hairline p-3 space-y-3 bg-carbon-surface-subtle"
          onSubmit={(e) => {
            e.preventDefault();
            void editor.submit();
          }}
          data-testid="pdm-ecr-edit-form"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-carbon-ink">ECR 초안 편집</h3>
            <div className="flex items-center gap-2 text-xs text-carbon-ink-muted" role="status" aria-live="polite">
              {draft.dirty && <span data-testid="pdm-ecr-dirty-indicator">수정됨</span>}
              {editor.pending && <span>저장 중...</span>}
              <span className="font-mono-num">기준 v{draft.baseVersion}</span>
            </div>
          </div>
          <PdmDraftAlerts editor={editor} detailQuery={detailQuery} />
          <div>
            <label htmlFor="pdm-ecr-edit-title" className="block text-xs font-semibold text-carbon-ink mb-1">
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
            <label htmlFor="pdm-ecr-edit-reason" className="block text-xs font-semibold text-carbon-ink mb-1">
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
              <h4 className="text-xs font-semibold text-carbon-ink">변경 요청 대상 (발행된 개정)</h4>
              <span className="text-[11px] text-carbon-ink-muted">대상 {draft.value.items.length}건</span>
            </div>
            {draft.value.items.length === 0 ? (
              <p className="text-xs text-carbon-ink-muted border border-carbon-hairline p-3 bg-carbon-surface-1">
                아직 대상이 없습니다. 아래에서 발행된 품목·BOM·문서 개정을 추가하세요.
              </p>
            ) : (
              <ul className="divide-y divide-carbon-hairline border border-carbon-hairline" data-testid="pdm-ecr-item-list">
                {draft.value.items.map((entry, index) => (
                  <li
                    key={`${entry.entityType}:${entry.entityId}`}
                    className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <p className="font-medium text-carbon-ink min-w-0">
                      <span className="font-mono-num mr-1.5">{entry.usage ?? entry.entityType}</span>
                      <span className="font-mono-num">{entry.number}</span> <span>{entry.name}</span>{' '}
                      <span className="text-carbon-ink-muted">{formatRevisionRef(entry.revision)}</span>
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
              disabled={!draft.dirty || editor.pending || !!conflict}
              disabledReason={conflict ? '충돌을 먼저 해결하세요.' : !draft.dirty ? '변경된 내용이 없습니다.' : undefined}
            >
              {editor.pending ? '저장 중...' : '초안 저장'}
            </Button>
            <Button
              variant="tertiary"
              size="sm"
              data-testid="pdm-ecr-discard-btn"
              disabled={!draft.dirty || editor.pending}
              onClick={() => editor.setDiscardOpen(true)}
            >
              변경 버리기
            </Button>
          </div>
        </form>
      ) : (
        <section className="space-y-2" aria-label="ECR 내용">
          <h3 className="text-sm font-semibold text-carbon-ink">ECR 내용</h3>
          <p className="text-xs text-carbon-ink-muted whitespace-pre-wrap" data-testid="pdm-ecr-reason">
            {item.reason}
          </p>
          {item.items.length === 0 ? (
            <EmptyState title="변경 요청 대상이 없습니다." />
          ) : (
            <TableScroll label="ECR 대상 표" className="border border-carbon-hairline" data-testid="pdm-ecr-items-table">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                    <th className="py-2 px-3 font-semibold">유형</th>
                    <th className="py-2 px-3 font-semibold">번호</th>
                    <th className="py-2 px-3 font-semibold">이름</th>
                    <th className="py-2 px-3 font-semibold">요청 대상 개정</th>
                  </tr>
                </thead>
                <tbody>
                  {item.items.map((entry) => (
                    <tr key={`${entry.entityType}:${entry.entityId}`} className="border-b border-carbon-hairline">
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

      <PdmDiscardDraftModal editor={editor} testIdPrefix="pdm-ecr">
        저장하지 않은 ECR 초안 변경을 버리고 최신 서버 내용으로 되돌립니다.
      </PdmDiscardDraftModal>

      <ChangeSubmitModal
        entity="ECR"
        entityId={ecrId}
        scopeId={scoped.id}
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        description="승인해도 대상 개정은 바뀌지 않습니다. 반려·회수되면 DRAFT로 돌아가고 초안 개정 번호가 1 오릅니다."
        baseVersion={fresh ? (detailQuery.data?.scopeVersion ?? null) : null}
        missingVersionMessage="ECR을 다시 조회한 뒤 시도하세요."
        reloading={detailQuery.status === 'refreshing'}
        detailError={detailQuery.error}
        onReloadDetail={detailQuery.reload}
        send={(payload, version, ctx) => pdmApi.submitEcr(scoped.id, ecrId, payload, version, ctx)}
        onRejected={reloadBoth}
        onLateScopeChange={() => void reloadBoth()}
        onSubmitted={async () => {
          setSubmitOpen(false);
          await reloadAfterWrite();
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
          await reloadAfterWrite();
        }}
      />
    </div>
  );
};

const EcrItemPicker: React.FC<{ scoped: PdmScope; onAdd: (input: EcrItem) => string | null }> = ({ scoped, onAdd }) => {
  const [entityType, setEntityType] = useState<ChangeEntityType>('PART');
  const [entityId, setEntityId] = useState('');
  const [revisionId, setRevisionId] = useState('');
  const [pickerError, setPickerError] = useState<string | null>(null);

  const { targets, listQuery, listLoading, revisionsQuery } = useChangeTargets(scoped.id, entityType, entityId);
  const released = useMemo(
    () => (revisionsQuery.data ?? []).filter((rev) => rev.state === 'RELEASED'),
    [revisionsQuery.data],
  );
  const selectedRevision = released.find((rev) => rev.revisionId === revisionId) ?? released[0] ?? null;

  const add = () => {
    setPickerError(null);
    const target = targets.find((t) => t.id === entityId);
    if (!target || !selectedRevision) {
      setPickerError('대상과 발행된 개정을 선택하세요.');
      return;
    }
    const error = onAdd({
      entityType,
      entityId,
      usage: target.usage,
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
    <div className="border border-carbon-hairline bg-carbon-surface-1 p-3 space-y-2" data-testid="pdm-ecr-item-picker">
      <p className="text-xs font-semibold text-carbon-ink">대상 추가</p>
      <PdmReadError query={listQuery} failed="대상 목록을 불러오지 못했습니다." />
      {pickerError && (
        <p role="alert" data-testid="pdm-ecr-picker-error" className="text-xs text-carbon-error">
          {pickerError}
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label htmlFor="pdm-ecr-item-type" className="block text-[11px] text-carbon-ink-muted mb-1">
            유형
          </label>
          <select
            id="pdm-ecr-item-type"
            data-testid="pdm-ecr-item-type"
            value={entityType}
            onChange={(e) => {
              setEntityType(e.target.value as ChangeEntityType);
              setEntityId('');
              setRevisionId('');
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
          <label htmlFor="pdm-ecr-item-entity" className="block text-[11px] text-carbon-ink-muted mb-1">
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
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            <option value="">
              {listLoading ? '불러오는 중...' : listQuery.data === null ? '불러오지 못함' : targets.length === 0 ? '대상 없음' : '대상 선택'}
            </option>
            {targets.map((target) => (
              <option key={target.id} value={target.id}>
                {target.usage && `${target.usage} · `}
                {target.number} — {target.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="pdm-ecr-item-revision" className="block text-[11px] text-carbon-ink-muted mb-1">
            발행된 개정
          </label>
          <select
            id="pdm-ecr-item-revision"
            data-testid="pdm-ecr-item-revision"
            value={selectedRevision?.revisionId ?? ''}
            disabled={!entityId || released.length === 0}
            onChange={(e) => setRevisionId(e.target.value)}
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            {released.length === 0 && (
              <option value="">
                {!entityId
                  ? '대상을 먼저 선택'
                  : revisionsQuery.status === 'loading'
                    ? '불러오는 중...'
                    : revisionsQuery.data === null
                      ? '불러오지 못함'
                      : '발행된 개정 없음'}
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
      <PdmReadError query={revisionsQuery} failed="개정을 불러오지 못했습니다." />
      <div className="flex justify-end">
        <Button
          variant="tertiary"
          size="sm"
          data-testid="pdm-ecr-item-add-btn"
          disabled={!entityId || !selectedRevision || listQuery.data === null}
          onClick={add}
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          대상 추가
        </Button>
      </div>
    </div>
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
          <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-ecr-eco-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-ecr-eco-number-input" className="block text-xs font-semibold text-carbon-ink mb-1">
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
          <AutoNumberButton
            target="ECO"
            scopeId={scoped.id}
            sourceId={ecrId}
            value={number}
            onNumber={setNumber}
            testId="pdm-ecr-eco-auto-number"
          />
        </div>
        <p className="text-[11px] text-carbon-ink-muted">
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
